// Standalone QA reference. No WebRTC, event loop or network in the timed call.
// Build with the locally installed libopus. See ROOMS.md.
#define _POSIX_C_SOURCE 200809L
#include <math.h>
#include <opus.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

enum {
  clients = 32, workers = 16, paths = clients * (clients - 1),
  rate = 48000, samples = 960, ticks = 60, cycles = clients - 1,
  frames = cycles * ticks, per_worker = paths / workers,
  calls = paths * frames,
};
static const uint64_t period = 20000000;
typedef struct { unsigned char data[1275]; int size; } Packet;
typedef struct { int first; uint64_t max_lag, max_batch, overruns, checksum; } Worker;

static Packet packets[clients][frames];
static OpusDecoder *decoders[paths];
static uint64_t wall[calls], cpu[calls], start;
static Worker jobs[workers];
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;

static void check(int ok, const char *why) {
  if (!ok) {
    fprintf(stderr, "%s\n", why);
    exit(1);
  }
}

static uint64_t now(clockid_t clock) {
  struct timespec t;
  check(clock_gettime(clock, &t) == 0, "clock_gettime");
  return (uint64_t)t.tv_sec * 1000000000 + t.tv_nsec;
}

static void prepare(int speaker) {
  int status;
  OpusEncoder *encoder = opus_encoder_create(rate, 1, OPUS_APPLICATION_VOIP, &status);
  check(encoder && status == OPUS_OK, "encoder");
  check(opus_encoder_ctl(encoder, OPUS_SET_BITRATE(24000)) == OPUS_OK, "bitrate");
  check(opus_encoder_ctl(encoder, OPUS_SET_DTX(1)) == OPUS_OK, "dtx");
  opus_int16 pcm[samples], quiet[samples] = {0};
  for (int round = 0; round < cycles; round++) {
    const double hz = 450 + 50 * ((speaker + round) % clients);
    for (int i = 0; i < samples; i++)
      pcm[i] = (opus_int16)(6000 * sin(6.283185307179586 * hz * i / rate));
    for (int tick = 0; tick < ticks; tick++) {
      Packet *p = &packets[speaker][round * ticks + tick];
      p->size = opus_encode(encoder, tick >= 12 && tick < 40 ? pcm : quiet,
                            samples, p->data, sizeof p->data);
      check(p->size > 0, "encode");
    }
  }
  opus_encoder_destroy(encoder);
}

static void *decode(void *argument) {
  Worker *w = argument;
  opus_int16 pcm[samples];
  check(pthread_mutex_lock(&gate) == 0, "start");
  check(pthread_mutex_unlock(&gate) == 0, "release");
  for (int frame = 0; frame < frames; frame++) {
    uint64_t due = start + frame * period, t;
    while ((t = now(CLOCK_MONOTONIC)) < due) {
      struct timespec pause = {0, (long)(due - t)};
      nanosleep(&pause, NULL);
    }
    if (t - due > w->max_lag) w->max_lag = t - due;
    for (int path = w->first; path < w->first + per_worker; path++) {
      const int receiver = path / (clients - 1);
      const int ordinal = path % (clients - 1);
      const int sender = ordinal + (ordinal >= receiver);
      const Packet *p = &packets[sender][frame];
      const int index = path * frames + frame;
      uint64_t before_cpu = now(CLOCK_THREAD_CPUTIME_ID);
      uint64_t before = now(CLOCK_MONOTONIC);
      int decoded = opus_decode(decoders[path], p->data, p->size, pcm, samples, 0);
      uint64_t after = now(CLOCK_MONOTONIC);
      uint64_t after_cpu = now(CLOCK_THREAD_CPUTIME_ID);
      check(decoded == samples, "decode");
      wall[index] = after - before;
      cpu[index] = after_cpu - before_cpu;
      w->checksum += (uint64_t)abs(pcm[samples / 2]);
    }
    uint64_t finish = now(CLOCK_MONOTONIC);
    if (finish - t > w->max_batch) w->max_batch = finish - t;
    if (finish > due + period) w->overruns++;
  }
  return NULL;
}

static int compare(const void *x, const void *y) {
  uint64_t a = *(const uint64_t *)x, b = *(const uint64_t *)y;
  return (a > b) - (a < b);
}

static void summary(const char *label, uint64_t *series, int n) {
  qsort(series, n, sizeof(*series), compare);
  double sum = 0;
  for (int i = 0; i < n; i++) sum += (double)series[i];
  printf(",\"%s_us\":{\"mean\":%.3f,\"p50\":%.3f,\"p95\":%.3f,\"p99\":%.3f,\"max\":%.3f}",
         label, sum / n / 1000, series[(n - 1) / 2] / 1000., series[(n * 95 - 1) / 100] / 1000.,
         series[(n * 99 - 1) / 100] / 1000., series[n - 1] / 1000.);
}

int main(void) {
  const char *enabled = getenv("LINGXI_TEST_LIVEKIT");
  check(enabled && !strcmp(enabled, "1"), "QA only");
  for (int i = 0; i < clients; i++) prepare(i);
  for (int i = 0; i < paths; i++) {
    int status;
    decoders[i] = opus_decoder_create(rate, 1, &status);
    check(decoders[i] && status == OPUS_OK, "decoder");
  }
  enum { probes = 20000 };
  static uint64_t overhead[probes];
  for (int i = 0; i < probes; i++) {
    uint64_t before = now(CLOCK_THREAD_CPUTIME_ID);
    (void)now(CLOCK_MONOTONIC);
    (void)now(CLOCK_MONOTONIC);
    overhead[i] = now(CLOCK_THREAD_CPUTIME_ID) - before;
  }
  pthread_t threads[workers];
  check(pthread_mutex_lock(&gate) == 0, "lock");
  for (int i = 0; i < workers; i++) {
    jobs[i].first = i * per_worker;
    check(pthread_create(&threads[i], NULL, decode, jobs + i) == 0, "worker");
  }
  start = now(CLOCK_MONOTONIC) + 100000000;
  check(pthread_mutex_unlock(&gate) == 0, "unlock");
  uint64_t lag = 0, batch = 0, overruns = 0;
  for (int i = 0; i < workers; i++) {
    check(pthread_join(threads[i], NULL) == 0 && jobs[i].checksum, "output");
    if (jobs[i].max_lag > lag) lag = jobs[i].max_lag;
    if (jobs[i].max_batch > batch) batch = jobs[i].max_batch;
    overruns += jobs[i].overruns;
  }
  double duration = (now(CLOCK_MONOTONIC) - start) / 1e6;
  for (int i = 0; i < paths; i++) opus_decoder_destroy(decoders[i]);
  printf("OPUS_DECODE {\"library\":\"%s\",\"workers\":%d,\"paths\":%d,\"calls\":%d,"
         "\"duration_ms\":%.2f,\"max_start_lag_ms\":%.3f,\"max_batch_ms\":%.3f,\"late_batches\":%llu",
         opus_get_version_string(), workers, paths, calls, duration, lag / 1e6, batch / 1e6,
         (unsigned long long)overruns);
  summary("wall", wall, calls);
  summary("cpu", cpu, calls);
  summary("cpu_timer", overhead, probes);
  printf("}\n");
  return 0;
}
