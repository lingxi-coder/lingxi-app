#include <assert.h>
#include <dispatch/dispatch.h>
#include <mach/mach.h>
#include <pthread.h>
#include <pthread/qos.h>
#include <stdio.h>

// Exercise the production scheduling decisions with deterministic thread
// snapshots, including a disappearing thread and a reused pthread address.
static thread_t ports[] = {1, 2, 3, 4, 5, 6, 7, 8};
static int failed, released, arrays, attempts, ends, scheduled;
static int redirects;

static int enumerate(task_t task, thread_act_array_t *threads, mach_msg_type_number_t *count) {
  assert(task == mach_task_self());
  if (failed) return KERN_FAILURE;
  *threads = ports;
  *count = sizeof(ports) / sizeof(*ports);
  return KERN_SUCCESS;
}
static int snapshot(thread_t port, int flavor, thread_info_t out, mach_msg_type_number_t *size) {
  assert(flavor == THREAD_EXTENDED_INFO && *size == THREAD_EXTENDED_INFO_COUNT);
  if (port == 1) return KERN_FAILURE;
  thread_extended_info_t state = (thread_extended_info_t)out;
  state->pth_priority = port == 2 ? 31 : 4;
  state->pth_curpri = port == 3 ? 37 : 4;
  state->pth_run_state = port == 4 ? TH_STATE_WAITING : TH_STATE_RUNNING;
  return KERN_SUCCESS;
}
static pthread_t lookup(thread_t port) {
  if (port == 5 || (port == 7 && redirects++)) return NULL;
  return (pthread_t)(uintptr_t)port;
}
static pthread_override_t promote(pthread_t worker, qos_class_t qos, int relative) {
  assert(qos == QOS_CLASS_USER_INITIATED && relative == 0);
  assert((uintptr_t)worker >= 6);
  ++attempts;
  return (uintptr_t)worker == 6 ? NULL : (pthread_override_t)worker;
}
static void delayed(dispatch_time_t at, dispatch_queue_t queue, void *token, dispatch_function_t callback) {
  assert(at != DISPATCH_TIME_FOREVER && queue && (uintptr_t)token == 8);
  ++scheduled;
  callback(token);
}
static void end(pthread_override_t token) {
  assert((uintptr_t)token == (uintptr_t)(7 + ends));
  ++ends;
}
static void drop(task_t task, thread_t port) {
  assert(task == mach_task_self() && port == ports[released]);
  ++released;
}
static void free_array(task_t task, vm_address_t address, vm_size_t size) {
  assert(task == mach_task_self() && address == (vm_address_t)ports && size == sizeof(ports));
  ++arrays;
}
#define task_threads enumerate
#define thread_info snapshot
#define pthread_from_mach_thread_np lookup
#define pthread_override_qos_class_start_np promote
#define pthread_override_qos_class_end_np end
#define dispatch_after_f delayed
#define mach_port_deallocate drop
#define vm_deallocate free_array
#include "../../native/crashlytics/shutdown_qos.h"

int main(void) {
  failed = 1;
  assert(assist_quit_workers() == 0 && !released && !arrays);
  failed = 0;
  assert(assist_quit_workers() == 1);
  assert(attempts == 3 && scheduled == 1 && ends == 2);
  assert(released == 8 && arrays == 1);
  puts("ok");
  return 0;
}
