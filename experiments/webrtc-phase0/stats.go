package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"time"
)

// MB = 1,000,000 bytes everywhere in this experiment.

type sample struct {
	Start, End time.Time
	NetBytes   int64
	ProcCPU    float64 // % of one core; -1 = n/a
	SysCPU     float64 // % of all cores; -1 = n/a
	RSSMB      float64
	WatchCPU   float64 // % of one core; -1 = n/a or not running
	TempC      float64 // -1 = n/a
}

type stats struct {
	netBytes atomic.Int64 // encrypted body bytes received
	chunks   atomic.Int64

	mu        sync.Mutex
	firstByte time.Time
	lastChunk time.Time
	samples   []sample
}

func (st *stats) addNet(n int) {
	st.mu.Lock()
	if st.firstByte.IsZero() {
		st.firstByte = time.Now()
	}
	st.mu.Unlock()
	st.netBytes.Add(int64(n))
}

func (st *stats) chunkDone() {
	st.chunks.Add(1)
	st.mu.Lock()
	st.lastChunk = time.Now()
	st.mu.Unlock()
}

func watchTicks(name string) map[string]uint64 {
	out := map[string]uint64{}
	for _, pid := range findPIDs(name) {
		if t, err := readProcTicks(pid); err == nil {
			out[pid] = t
		}
	}
	return out
}

func fmtPct(v float64) string {
	if v < 0 {
		return "  n/a"
	}
	return fmt.Sprintf("%4.0f%%", v)
}

// run samples once per second until done and prints one line per sample.
func (st *stats) run(done <-chan struct{}, watch string) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	start := time.Now()
	prevT, prevNet := start, st.netBytes.Load()
	prevSys, sysErr := readSysCPU()
	prevSelf, selfErr := readProcTicks("self")
	prevWatch := watchTicks(watch)
	fmt.Printf("\n%6s %11s %11s %9s %6s | %-10s %-10s %-8s | %-9s | %s\n",
		"time", "now", "average", "received", "chunks", "bridge CPU", "system CPU", "RSS", watch+" CPU", "temp")
	for {
		select {
		case <-done:
			return
		case now := <-tick.C:
			dt := now.Sub(prevT).Seconds()
			net := st.netBytes.Load()
			s := sample{Start: prevT, End: now, NetBytes: net - prevNet, ProcCPU: -1, SysCPU: -1, WatchCPU: -1, TempC: -1}
			if self, err := readProcTicks("self"); err == nil && selfErr == nil {
				s.ProcCPU = float64(self-prevSelf) / clockTicksPerSecond / dt * 100
				prevSelf = self
			}
			if c, err := readSysCPU(); err == nil && sysErr == nil && c.total > prevSys.total {
				s.SysCPU = float64(c.busy-prevSys.busy) / float64(c.total-prevSys.total) * 100
				prevSys = c
			}
			if rss, _, err := readSelfMemKB(); err == nil {
				s.RSSMB = float64(rss) / 1024
			}
			if watch != "" {
				cur := watchTicks(watch)
				if len(cur) > 0 {
					var d uint64
					for pid, v := range cur {
						if p, ok := prevWatch[pid]; ok && v >= p {
							d += v - p
						}
					}
					s.WatchCPU = float64(d) / clockTicksPerSecond / dt * 100
				}
				prevWatch = cur
			}
			if t, err := readTempC(); err == nil {
				s.TempC = t
			}
			st.mu.Lock()
			st.samples = append(st.samples, s)
			first := st.firstByte
			st.mu.Unlock()

			avg := 0.0
			if !first.IsZero() && now.Sub(first) > 0 {
				avg = float64(net) / 1e6 / now.Sub(first).Seconds()
			}
			temp := "  n/a"
			if s.TempC >= 0 {
				temp = fmt.Sprintf("%.1f°C", s.TempC)
			}
			fmt.Printf("%5.0fs %6.2f MB/s %6.2f MB/s %6.1f MB %6d | %-10s %-10s %5.0f MB | %-9s | %s\n",
				now.Sub(start).Seconds(), float64(s.NetBytes)/1e6/dt, avg, float64(net)/1e6, st.chunks.Load(),
				fmtPct(s.ProcCPU), fmtPct(s.SysCPU), s.RSSMB, fmtPct(s.WatchCPU), temp)
			prevT, prevNet = now, net
		}
	}
}

type summary struct {
	Tool          string   `json:"tool"`
	Date          string   `json:"date"`
	Result        string   `json:"result"`
	ResultNote    string   `json:"resultNote"`
	EndReason     string   `json:"endReason"`
	CandidatePair string   `json:"candidatePair"`
	Cores         int      `json:"cores"`
	Fsync         bool     `json:"fsync"`
	Chunks        int64    `json:"chunks"`
	EncryptedMB   float64  `json:"encryptedMB"`
	PlainMB       float64  `json:"plainMB"`
	Seconds       float64  `json:"seconds"`
	AvgMBps       float64  `json:"avgMBps"`
	Min10sMBps    *float64 `json:"min10sMBps"`
	BridgeCPUAvg  float64  `json:"bridgeCpuAvgPctOfOneCore"`
	BridgeCPUMax  float64  `json:"bridgeCpuMaxPctOfOneCore"`
	SystemCPUAvg  float64  `json:"systemCpuAvgPctOfAllCores"`
	SystemCPUMax  float64  `json:"systemCpuMaxPctOfAllCores"`
	PeakRSSMB     float64  `json:"peakRssMB"`
	WatchProcess  string   `json:"watchProcess"`
	WatchCPUAvg   *float64 `json:"watchCpuAvgPctOfOneCore"`
	WatchCPUMax   *float64 `json:"watchCpuMaxPctOfOneCore"`
	MaxTempC      *float64 `json:"maxTempC"`
	Verified      bool     `json:"browserFetchedDigest"`
	Digest        string   `json:"digest"`
}

func (st *stats) summarize(endReason string, pair pairInfo, watch string, fsync bool, s *session) summary {
	st.mu.Lock()
	defer st.mu.Unlock()
	sum := summary{
		Tool: "n-signage webrtc phase0 " + version, Date: time.Now().Format(time.RFC3339), EndReason: endReason,
		CandidatePair: pair.String(), Cores: runtime.NumCPU(), Fsync: fsync, Chunks: st.chunks.Load(),
		EncryptedMB: float64(st.netBytes.Load()) / 1e6, PlainMB: float64(s.plainBytes) / 1e6,
		WatchProcess: watch, Verified: s.verified.Load(),
	}
	if len(s.chunkHashes) > 0 {
		d := sha256Hex(s.chunkHashes)
		sum.Digest = d
	}
	if !st.firstByte.IsZero() && st.lastChunk.After(st.firstByte) {
		sum.Seconds = st.lastChunk.Sub(st.firstByte).Seconds()
		sum.AvgMBps = sum.EncryptedMB / sum.Seconds
	}
	var n, wn int
	var watchSum, watchMax, tempMax float64 = 0, -1, -1
	var full []float64
	for _, x := range st.samples {
		if st.firstByte.IsZero() || !x.End.After(st.firstByte) || !x.Start.Before(st.lastChunk) {
			continue // outside the transfer
		}
		n++
		if x.ProcCPU >= 0 {
			sum.BridgeCPUAvg += x.ProcCPU
			sum.BridgeCPUMax = max(sum.BridgeCPUMax, x.ProcCPU)
		}
		if x.SysCPU >= 0 {
			sum.SystemCPUAvg += x.SysCPU
			sum.SystemCPUMax = max(sum.SystemCPUMax, x.SysCPU)
		}
		if x.WatchCPU >= 0 {
			wn++
			watchSum += x.WatchCPU
			watchMax = max(watchMax, x.WatchCPU)
		}
		tempMax = max(tempMax, x.TempC)
		if !x.Start.Before(st.firstByte) && !x.End.After(st.lastChunk) {
			full = append(full, float64(x.NetBytes)/1e6/x.End.Sub(x.Start).Seconds())
		}
	}
	if n > 0 {
		sum.BridgeCPUAvg /= float64(n)
		sum.SystemCPUAvg /= float64(n)
	}
	if wn > 0 {
		a := watchSum / float64(wn)
		sum.WatchCPUAvg, sum.WatchCPUMax = &a, &watchMax
	}
	if tempMax >= 0 {
		sum.MaxTempC = &tempMax
	}
	if len(full) >= 10 {
		minW := -1.0
		for i := 0; i+10 <= len(full); i++ {
			w := 0.0
			for _, v := range full[i : i+10] {
				w += v
			}
			w /= 10
			if minW < 0 || w < minW {
				minW = w
			}
		}
		sum.Min10sMBps = &minW
	}
	if _, hwm, err := readSelfMemKB(); err == nil {
		sum.PeakRSSMB = float64(hwm) / 1024
	}

	switch {
	case sum.Chunks == 0 || sum.Seconds < 10:
		sum.Result, sum.ResultNote = "INCOMPLETE", "too little data for a measurement (send at least 200 MB)"
	case sum.AvgMBps < gateMBps:
		sum.Result, sum.ResultNote = "FAIL", fmt.Sprintf("average %.2f MB/s is below the %.0f MB/s gate", sum.AvgMBps, gateMBps)
	case sum.PeakRSSMB >= gateRSSMB:
		sum.Result, sum.ResultNote = "FAIL", fmt.Sprintf("peak memory %.0f MB is not below %.0f MB", sum.PeakRSSMB, gateRSSMB)
	default:
		sum.Result, sum.ResultNote = "PASS", "speed and memory gates met; MPV smoothness must be judged by eye"
	}
	return sum
}

func printSummary(s summary) {
	opt := func(p *float64, unit string) string {
		if p == nil {
			return "n/a"
		}
		return fmt.Sprintf("%.1f%s", *p, unit)
	}
	fmt.Println()
	fmt.Println("================ Phase 0 summary ================")
	fmt.Printf("Result:            %s (%s)\n", s.Result, s.ResultNote)
	fmt.Printf("Run ended:         %s\n", s.EndReason)
	fmt.Printf("Connection:        %s\n", s.CandidatePair)
	fmt.Printf("Received:          %d chunks, %.1f MB encrypted in %.1f s\n", s.Chunks, s.EncryptedMB, s.Seconds)
	fmt.Printf("Average speed:     %.2f MB/s   (gate: >= %.0f MB/s)\n", s.AvgMBps, gateMBps)
	fmt.Printf("Slowest 10 s:      %s\n", opt(s.Min10sMBps, " MB/s"))
	fmt.Printf("Bridge CPU:        avg %.0f%%, max %.0f%% of one core (%d cores)\n", s.BridgeCPUAvg, s.BridgeCPUMax, s.Cores)
	fmt.Printf("System CPU:        avg %.0f%%, max %.0f%% of all cores\n", s.SystemCPUAvg, s.SystemCPUMax)
	fmt.Printf("Peak memory (RSS): %.0f MB   (gate: < %.0f MB)\n", s.PeakRSSMB, gateRSSMB)
	fmt.Printf("%s CPU:           avg %s, max %s of one core\n", s.WatchProcess, opt(s.WatchCPUAvg, "%"), opt(s.WatchCPUMax, "%"))
	fmt.Printf("Max temperature:   %s\n", opt(s.MaxTempC, "°C"))
	fmt.Printf("Integrity digest:  %s (compare with the test page)\n", s.Digest)
	fmt.Println("=================================================")
}

func writeResult(dir string, s summary) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "run-"+time.Now().Format("20060102-150405")+".json")
	data, _ := json.MarshalIndent(s, "", "  ")
	return path, os.WriteFile(path, append(data, '\n'), 0o600)
}
