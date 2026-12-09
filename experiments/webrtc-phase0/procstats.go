package main

// Read-only resource sampling from /proc and /sys (Linux). On other systems every
// reader returns an error and the value is shown as "n/a".

import (
	"bufio"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// USER_HZ is 100 on Linux arm64 and amd64.
const clockTicksPerSecond = 100.0

type sysCPU struct{ busy, total uint64 }

// readSysCPU returns the aggregate counters from the first line of /proc/stat.
func readSysCPU() (sysCPU, error) {
	f, err := os.Open("/proc/stat")
	if err != nil {
		return sysCPU{}, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	if !sc.Scan() {
		return sysCPU{}, errors.New("empty /proc/stat")
	}
	fields := strings.Fields(sc.Text())
	if len(fields) < 8 || fields[0] != "cpu" {
		return sysCPU{}, errors.New("unexpected /proc/stat")
	}
	var c sysCPU
	for i, f := range fields[1:] {
		if i >= 8 { // user nice system idle iowait irq softirq steal
			break
		}
		v, _ := strconv.ParseUint(f, 10, 64)
		c.total += v
		if i != 3 && i != 4 { // idle, iowait
			c.busy += v
		}
	}
	return c, nil
}

// readProcTicks returns utime+stime of a process, in clock ticks.
func readProcTicks(pid string) (uint64, error) {
	data, err := os.ReadFile(filepath.Join("/proc", pid, "stat"))
	if err != nil {
		return 0, err
	}
	s := string(data)
	i := strings.LastIndexByte(s, ')')
	if i < 0 {
		return 0, errors.New("unexpected stat")
	}
	fields := strings.Fields(s[i+1:]) // fields[0] is field 3 (state)
	if len(fields) < 13 {
		return 0, errors.New("unexpected stat")
	}
	ut, _ := strconv.ParseUint(fields[11], 10, 64) // field 14
	st, _ := strconv.ParseUint(fields[12], 10, 64) // field 15
	return ut + st, nil
}

// readSelfMemKB returns VmRSS and VmHWM (peak RSS) of this process, in KiB.
func readSelfMemKB() (rss, hwm uint64, err error) {
	f, err := os.Open("/proc/self/status")
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "VmRSS:":
			rss, _ = strconv.ParseUint(fields[1], 10, 64)
		case "VmHWM:":
			hwm, _ = strconv.ParseUint(fields[1], 10, 64)
		}
	}
	return rss, hwm, nil
}

// findPIDs returns the ids of processes whose command name equals name.
func findPIDs(name string) []string {
	if name == "" {
		return nil
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if !e.IsDir() || e.Name()[0] < '0' || e.Name()[0] > '9' {
			continue
		}
		comm, err := os.ReadFile(filepath.Join("/proc", e.Name(), "comm"))
		if err == nil && strings.TrimSpace(string(comm)) == name {
			out = append(out, e.Name())
		}
	}
	return out
}

// readTempC returns the SoC temperature in °C.
func readTempC() (float64, error) {
	data, err := os.ReadFile("/sys/class/thermal/thermal_zone0/temp")
	if err != nil {
		return 0, err
	}
	v, err := strconv.ParseFloat(strings.TrimSpace(string(data)), 64)
	return v / 1000, err
}
