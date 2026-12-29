package main

import (
	"testing"
	"time"
)

func TestAllTonesWithPadding(t *testing.T) {
	setup()
	for i := range clients {
		enc, closeEncoder := encode()
		dec, closeDecoder := decode()
		var pcm [size]int16
		seen := false
		for tick := range 60 {
			source := &silence
			if tick >= 12 && tick < 40 {
				source = &tones[i].pcm
			}
			packet, encoded := enc(source)
			if len(packet) < 72 || len(packet) < encoded {
				t.Fatal("payload floor")
			}
			wall, cpu := dec(packet, &pcm)
			if wall < 0 || cpu < 0 {
				t.Fatal("negative time")
			}
			strength := match(&pcm, &tones[i])
			if tick < 12 && strength > 0.55 {
				t.Fatal("false positive on silence")
			}
			if tick >= 12 && tick < 40 && strength > 0.55 {
				seen = true
			}
			if tick == 25 && match(&pcm, &tones[(i+1)%clients]) > 0.55 {
				t.Fatal("wrong publisher")
			}
		}
		closeDecoder()
		closeEncoder()
		if !seen {
			t.Fatalf("missing tone %d", i)
		}
	}
}

func TestPhasesAndPercentiles(t *testing.T) {
	defer func() { synchronized = false }()
	for i := range clients {
		synchronized = true
		if phase(i) != 0 {
			t.Fatal("staggered burst")
		}
		synchronized = false
		if phase(i) != int64(i/2)*int64(1250*time.Microsecond) {
			t.Fatal("wrong phase")
		}
	}
	values := make([]int64, 100)
	for i := range values {
		values[i] = int64(100-i) * 1000
	}
	z := percent(values, 1000)
	if z["max"] != 100 || z["p99"] != 99 || z["p95"] != 95 || z["p50"] != 50 {
		t.Fatal(z)
	}
}
