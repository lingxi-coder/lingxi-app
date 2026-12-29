//go:build darwin || linux

package main

/*
#cgo pkg-config: opus
#include <opus.h>
#include <stdint.h>
#include <time.h>

static int64_t nanos(clockid_t clock) {
    struct timespec t;
    if (clock_gettime(clock, &t)) return -1;
    return ((int64_t)t.tv_sec)*1000000000 + t.tv_nsec;
}

static OpusEncoder* newEncoder(void){
    int status;
    OpusEncoder *e = opus_encoder_create(48000, 1, OPUS_APPLICATION_VOIP, &status);
    if (!e) return NULL;
    if(opus_encoder_ctl(e, OPUS_SET_BITRATE(24000)) != OPUS_OK ||
       opus_encoder_ctl(e, OPUS_SET_DTX(1)) != OPUS_OK) {
        opus_encoder_destroy(e);
        return NULL;
    }
    return e;
}

static int measure(OpusDecoder *d, unsigned char *packet, int size, opus_int16 *pcm, int64_t *timing) {
    const int64_t cpu = nanos(CLOCK_THREAD_CPUTIME_ID);
    const int64_t start = nanos(CLOCK_MONOTONIC);
    int n = opus_decode(d, packet, size, pcm, 960, 0);
    const int64_t end = nanos(CLOCK_MONOTONIC);
    const int64_t done = nanos(CLOCK_THREAD_CPUTIME_ID);
    if (start < 0 || cpu < 0 || end < start || done < cpu) return -1;
    timing[0] = end - start;
    timing[1] = done - cpu;
    return n;
}
*/
import "C"

import (
	"math"
	"unsafe"
)

const size = 960

type waveform struct {
	pcm      [size]int16
	sin, cos [size]float64
}

var tones [clients]waveform
var silence [size]int16

func setup() {
	for i := range tones {
		for j := range size {
			a, b := math.Sincos(2 * math.Pi * float64((450+50*i)*j) / 48000)
			tones[i].sin[j], tones[i].cos[j], tones[i].pcm[j] = a, b, int16(6000*a)
		}
	}
}
func encode() (func(*[size]int16) ([]byte, int), func()) {
	e := C.newEncoder()
	if e == nil {
		panic("Opus encoder")
	}
	var buf [1275]byte
	return func(pcm *[size]int16) ([]byte, int) {
		n := C.opus_encode(e, (*C.opus_int16)(unsafe.Pointer(&pcm[0])), size, (*C.uchar)(&buf[0]), 1275)
		if n <= 0 {
			panic("Opus encode")
		}
		// Native mono Opus does not have the same transport overhead as
		// WebRTC. Keep every 20 ms transmission at least 72 bytes (28.8 kb/s).
		original := int(n)
		if n < 72 {
			if C.opus_packet_pad((*C.uchar)(&buf[0]), n, 72) != C.OPUS_OK {
				panic("Opus pad")
			}
			n = 72
		}
		return buf[:n], original
	}, func() { C.opus_encoder_destroy(e) }
}
func decode() (func([]byte, *[size]int16) (int64, int64), func()) {
	d := C.opus_decoder_create(48000, 1, nil)
	if d == nil {
		panic("Opus decoder")
	}
	var timing [2]C.int64_t
	return func(payload []byte, pcm *[size]int16) (int64, int64) {
		var p *C.uchar
		if len(payload) > 0 {
			p = (*C.uchar)(&payload[0])
		}
		n := C.measure(d, p, C.int(len(payload)), (*C.opus_int16)(unsafe.Pointer(&pcm[0])), &timing[0])
		if n != size {
			panic("Opus decode")
		}
		return int64(timing[0]), int64(timing[1])
	}, func() { C.opus_decoder_destroy(d) }
}
func match(x *[size]int16, wave *waveform) float64 {
	var a, b, p float64
	for i, v := range x {
		s := float64(v)
		a += s * wave.sin[i]
		b += s * wave.cos[i]
		p += s * s
	}
	if p <= size*1000000 {
		return 0
	}
	return math.Min(1, 2*(a*a+b*b)/size/p)
}
