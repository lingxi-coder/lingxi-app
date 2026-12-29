// QA only. Each participant connects through the production seat/confirmation
// path. Tokens are read from a private pipe and never written to disk.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/livekit/protocol/livekit"
	"github.com/livekit/protocol/logger"
	lk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

var epoch = time.Now()

func clock() int64 { return time.Since(epoch).Nanoseconds() }

var start atomic.Int64
var stopping atomic.Bool
var invalid atomic.Int64
var ready atomic.Int64
var reading sync.WaitGroup
var lifecycle sync.Mutex
var idle = []byte{0xf8, 0xff, 0xfe}
var all [clients]client
var streams [clients][clients]atomic.Pointer[stream]
var memoryStart, memoryEnd runtime.MemStats
var input = json.NewDecoder(os.Stdin)
var output = json.NewEncoder(os.Stdout)

type client struct {
	room                                       *lk.Room
	track                                      *lk.LocalTrack
	identity                                   string
	capture                                    [cycles]int64
	bytes, encoded, submitted, overdue, maxLag int64
}
type stream struct {
	peer, receiver                        int
	bytes, packets, gaps, outOfOrder, pcm int64
	last, largestGap                      int64
	first                                 [cycles]int64
	quality                               [cycles]float64
	cpu, wall                             []int64
}

func await(label string, fn func() bool) {
	end := time.Now().Add(45 * time.Second)
	for !fn() {
		if time.Now().After(end) || invalid.Load() != 0 {
			panic(fmt.Sprintf("%s invalid=%d ready=%d", label, invalid.Load(), ready.Load()))
		}
		time.Sleep(25 * time.Millisecond)
	}
}
func sample(t *lk.LocalTrack, b []byte) {
	if t.WriteSample(media.Sample{Data: b, Duration: period}, nil) != nil {
		panic("publish failed")
	}
}
func send(i int) {
	c := &all[i]
	encode, close := encode()
	defer close()
	for tick := 0; tick < frames; tick++ {
		due := start.Load() + phase(i) + int64(tick)*int64(period)
		time.Sleep(time.Duration(due - clock()))
		cycle, part := tick/60, tick%60
		pcm := &silence
		if part >= 12 && part < 40 {
			pcm = &tones[(i+cycle)%clients].pcm
		}
		now := clock()
		if part == 12 {
			c.capture[cycle] = now
		}
		c.maxLag = max(c.maxLag, now-due)
		if now-due >= int64(period) {
			c.overdue++
		}
		data, original := encode(pcm)
		c.encoded += int64(original)
		sample(c.track, data)
		c.bytes += int64(len(data))
		c.submitted++
	}
}
func (s *stream) receive(track *webrtc.TrackRemote) {
	defer reading.Done()
	consume, close := decode()
	defer close()
	var frame [size]int16
	var previous uint16
	// The SDK delivers one RTP packet at a time. Its storage only lives until
	// the next read. Each stream owns its packet and decode buffer.
	var wire [2048]byte
	var packet rtp.Packet
	var warmed bool
	for {
		n, _, err := track.Read(wire[:])
		if err == nil {
			err = packet.Unmarshal(wire[:n])
		}
		if err != nil {
			if !stopping.Load() {
				if invalid.Add(1) == 1 {
					fmt.Fprintln(os.Stderr, "invalid: read")
				}
			}
			return
		}
		payload := packet.Payload
		if len(payload) == 0 {
			continue
		}
		anchor := start.Load()
		if anchor == 0 || clock() < anchor {
			// A subscription can start with server-generated silence. Only
			// our own Opus marker establishes that the publisher is reachable.
			if !bytes.Equal(payload, idle) {
				continue
			}
			if !warmed || int16(packet.SequenceNumber-previous) > 0 {
				previous = packet.SequenceNumber
			}
			if !warmed {
				warmed = true
				ready.Add(1)
			}
			continue
		}
		if clock() > anchor+int64(frames*period+160*time.Millisecond) || stopping.Load() {
			continue
		}
		if !warmed {
			if invalid.Add(1) == 1 {
				fmt.Fprintln(os.Stderr, "invalid: no warm-up")
			}
			return
		}
		delta := int(int16(packet.SequenceNumber - previous))
		if delta <= 0 {
			s.outOfOrder++
			continue
		}
		if delta > frames {
			if invalid.Add(1) == 1 {
				fmt.Fprintln(os.Stderr, "invalid: invalid sequence")
			}
			return
		}
		previous = packet.SequenceNumber
		// Decode loss concealment separately. It earns no tone match or RX bytes.
		for missed := 1; missed < delta; missed++ {
			consume(nil, &frame)
			s.gaps++
			s.pcm += size
		}
		wall, cpu := consume(payload, &frame)
		arrival := clock()
		s.largestGap = max(s.largestGap, arrival-max(anchor, s.last))
		s.last = arrival
		s.cpu = append(s.cpu, cpu)
		s.wall = append(s.wall, wall)
		s.bytes += int64(len(payload))
		s.packets++
		s.pcm += size
		cycle := int((arrival - anchor) / int64(60*period))
		if cycle < cycles && s.first[cycle] == 0 {
			strength := match(&frame, &tones[(s.peer+cycle)%clients])
			if strength > 0.55 {
				s.first[cycle] = arrival
				s.quality[cycle] = strength
			}
		}
	}
}
func connect(i int, token string) {
	cb := lk.NewRoomCallback()
	cb.OnDisconnected = func() {
		if !stopping.Load() {
			if invalid.Add(1) == 1 {
				fmt.Fprintln(os.Stderr, "invalid: disconnect")
			}
		}
	}
	cb.OnReconnecting = func() {
		if !stopping.Load() {
			if invalid.Add(1) == 1 {
				fmt.Fprintln(os.Stderr, "invalid: reconnect")
			}
		}
	}
	cb.OnTrackSubscriptionFailed = func(_ string, _ *lk.RemoteParticipant) {
		if !stopping.Load() {
			if invalid.Add(1) == 1 {
				fmt.Fprintln(os.Stderr, "invalid: subscription")
			}
		}
	}
	cb.OnTrackUnsubscribed = func(_ *webrtc.TrackRemote, _ *lk.RemoteTrackPublication, _ *lk.RemoteParticipant) {
		if !stopping.Load() {
			if invalid.Add(1) == 1 {
				fmt.Fprintln(os.Stderr, "invalid: unsubscribe")
			}
		}
	}
	cb.OnTrackSubscribed = func(t *webrtc.TrackRemote, p *lk.RemoteTrackPublication, r *lk.RemoteParticipant) {
		if stopping.Load() {
			return
		}
		if p.Source() != livekit.TrackSource_MICROPHONE || !strings.EqualFold(t.Codec().MimeType, webrtc.MimeTypeOpus) {
			if invalid.Add(1) == 1 {
				fmt.Fprintln(os.Stderr, "invalid: unexpected codec", p.Source(), t.Codec().MimeType)
			}
			return
		}
		for j := range clients {
			if i != j && all[j].identity == r.Identity() {
				stream := &stream{receiver: i, peer: j, cpu: make([]int64, 0, frames), wall: make([]int64, 0, frames)}
				if !streams[i][j].CompareAndSwap(nil, stream) {
					if invalid.Add(1) == 1 {
						fmt.Fprintln(os.Stderr, "invalid: duplicate")
					}
					return
				}
				lifecycle.Lock()
				defer lifecycle.Unlock()
				if stopping.Load() {
					return
				}
				reading.Add(1)
				go stream.receive(t)
				return
			}
		}
		if invalid.Add(1) == 1 {
			fmt.Fprintln(os.Stderr, "invalid: unidentified")
		}
	}
	room, err := lk.ConnectToRoomWithToken("ws://127.0.0.1:38960", token, cb, lk.WithAutoSubscribe(false), lk.WithLogger(logger.GetDiscardLogger()), lk.WithDisableTURN(), lk.WithDisableRegionDiscovery())
	if err != nil {
		panic("unable to join private SFU")
	}
	all[i].room = room
	all[i].identity = room.LocalParticipant.Identity()
	if err := output.Encode(map[string]any{"index": i, "sid": room.LocalParticipant.SID()}); err != nil {
		panic("no controller")
	}
}
func release() {
	lifecycle.Lock()
	already := stopping.Swap(true)
	lifecycle.Unlock()
	if already {
		return
	}
	for i := range clients {
		if all[i].room != nil {
			all[i].room.Disconnect()
		}
	}
	reading.Wait()
}
func parallel(fn func(int)) {
	var active sync.WaitGroup
	for i := range clients {
		active.Go(func() { fn(i) })
	}
	active.Wait()
}
func main() {
	if os.Getenv("LINGXI_TEST_LIVEKIT") != "1" {
		panic("QA only")
	}
	lk.SetLogger(logger.GetDiscardLogger())
	setup()
	defer release()
	for i := range clients {
		var request struct{ Token string }
		if input.Decode(&request) != nil || request.Token == "" {
			panic("missing admission")
		}
		connect(i, request.Token)
	}
	var command struct {
		Run  bool
		Sync bool
	}
	if input.Decode(&command) != nil || !command.Run {
		panic("no grant")
	}
	synchronized = command.Sync
	parallel(func(i int) {
		track, err := lk.NewLocalSampleTrack(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2})
		if err != nil {
			panic("no local track")
		}
		all[i].track = track
		_, err = all[i].room.LocalParticipant.PublishTrack(track, &lk.TrackPublicationOptions{Name: "mic", Source: livekit.TrackSource_MICROPHONE})
		if err != nil {
			panic("unable to publish")
		}
	})
	if output.Encode("published") != nil {
		panic("controller disconnected")
	}
	for i := range clients {
		for j := range clients {
			if i == j {
				continue
			}
			var pub *lk.RemoteTrackPublication
			await("publication", func() bool {
				p := all[i].room.GetParticipantByIdentity(all[j].identity)
				if p == nil {
					return false
				}
				pub, _ = p.GetTrackPublication(livekit.TrackSource_MICROPHONE).(*lk.RemoteTrackPublication)
				return pub != nil
			})
			if pub.SetSubscribed(true) != nil {
				panic("subscription")
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	await("first RTP on all routes", func() bool {
		for i := range clients {
			sample(all[i].track, idle)
		}
		return ready.Load() == paths
	})
	if output.Encode("ready") != nil {
		panic("controller disconnected")
	}
	runtime.ReadMemStats(&memoryStart)
	start.Store(clock() + int64(1200*time.Millisecond))
	parallel(send)
	end := start.Load() + int64(frames*period)
	time.Sleep(time.Duration(end-clock()) + 160*time.Millisecond)
	runtime.ReadMemStats(&memoryEnd)
	if output.Encode("finished") != nil {
		panic("controller disconnected")
	}
	var ack struct{ Release bool }
	if input.Decode(&ack) != nil || !ack.Release {
		panic("no shutdown acknowledgement")
	}
	release()
	report(end)
}

func report(end int64) {
	var rx, tx, encoded, packets, lost, late, missing, backlog, stale, short, reo, submitted, lag, overdue, pcm, largestGap int64
	delays := make([]int64, 0, paths*cycles)
	planned := make([]int64, 0, paths*cycles)
	cpu := make([]int64, 0, paths*frames)
	wall := make([]int64, 0, paths*frames)
	minimum := int64(1 << 62)
	energy := make([]float64, 0, paths*cycles)
	for i := range clients {
		c := &all[i]
		submitted += c.submitted
		tx += c.bytes
		encoded += c.encoded
		lag = max(lag, c.maxLag)
		overdue += c.overdue
		for j := range clients {
			if i == j {
				continue
			}
			s := streams[i][j].Load()
			if s == nil || s.peer != j || s.receiver != i {
				panic("missing path")
			}
			rx += s.bytes
			packets += s.packets
			lost += s.gaps
			reo += s.outOfOrder
			pcm += s.pcm
			gap := max(s.largestGap, end-s.last)
			largestGap = max(largestGap, gap)
			minimum = min(minimum, s.pcm)
			if gap > int64(limit) || s.pcm != frames*size || s.bytes <= 5000 {
				short++
			}
			wall = append(wall, s.wall...)
			cpu = append(cpu, s.cpu...)
			for k, at := range s.first {
				if at == 0 {
					missing++
					continue
				}
				energy = append(energy, s.quality[k])
				submittedAt := all[j].capture[k]
				due := start.Load() + phase(j) + int64(k*60+12)*int64(period)
				delays = append(delays, at-submittedAt)
				planned = append(planned, at-due)
				switch {
				case at < submittedAt || submittedAt == 0:
					stale++
				case at-submittedAt > int64(limit):
					late++
				case at-due > int64(limit):
					backlog++
				}
			}
		}
	}
	data := map[string]any{"sync": synchronized, "paths": ready.Load(), "submitted": submitted, "allocatedBytes": memoryEnd.TotalAlloc - memoryStart.TotalAlloc, "gcCycles": memoryEnd.NumGC - memoryStart.NumGC, "gcPauseUs": (memoryEnd.PauseTotalNs - memoryStart.PauseTotalNs) / 1000,
		"samples": pcm, "minSamples": minimum, "shortPaths": short, "maxPcmGapMs": float64(largestGap) / 1e6,
		"timing": percent(delays, 1e6), "scheduled": percent(planned, 1e6), "cpu_us": percent(cpu, 1e3), "wall_us": percent(wall, 1e3),
		"late": late, "missing": missing, "backlogged": backlog, "stale": stale, "detected": len(delays),
		"maxFrameLag": float64(lag) / 1e6, "overdueFrames": overdue, "txBytes": tx, "encodedBytes": encoded, "rxBytes": rx, "decodedPackets": packets,
		"concealed": lost, "outOfOrder": reo, "invalid": invalid.Load()}
	if len(energy) > 0 {
		sort.Float64s(energy)
		data["medianToneEnergy"] = energy[len(energy)/2]
	}
	if output.Encode(data) != nil {
		panic("controller disconnected")
	}
}
