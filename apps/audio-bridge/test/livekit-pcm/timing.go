package main

import (
	"sort"
	"time"
)

const (
	clients = 32
	paths   = clients * (clients - 1)
	cycles  = clients - 1
	frames  = 60 * cycles
	period  = 20 * time.Millisecond
	limit   = 850 * time.Millisecond
)

var synchronized bool

func phase(i int) int64 {
	if synchronized {
		return 0
	}
	return int64(i/2) * int64(period) / 16
}

func percent(samples []int64, scale float64) map[string]float64 {
	if len(samples) == 0 {
		return nil
	}
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	var sum int64
	for _, v := range samples {
		sum += v
	}
	return map[string]float64{"mean": float64(sum) / float64(len(samples)) / scale, "p50": float64(samples[(len(samples)-1)/2]) / scale, "p95": float64(samples[(len(samples)*95-1)/100]) / scale, "p99": float64(samples[(len(samples)*99-1)/100]) / scale, "max": float64(samples[len(samples)-1]) / scale}
}
