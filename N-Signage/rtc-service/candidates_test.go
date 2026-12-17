package main

import (
	"strings"
	"testing"
)

func TestCandidateSummaryFlagsSymmetricNAT(t *testing.T) {
	c := func(typ, ip, port string) string {
		return "a=candidate:1 1 udp 2130706431 " + ip + " " + port + " typ " + typ + "\r\n"
	}
	// one local socket, the same public port from every STUN server: hole-punchable
	good := c("host", "192.168.1.5", "40000") + c("srflx", "103.1.2.3", "61000") + c("srflx", "103.1.2.3", "61000")
	if got := candidateTypes(good); strings.Contains(got, "SYMMETRIC") || !strings.Contains(got, "public ports 1") {
		t.Fatalf("good NAT summary: %q", got)
	}
	// one local socket, a new public port per server: symmetric
	sym := c("host", "172.31.9.1", "40000") + c("srflx", "49.2.3.4", "1001") + c("srflx", "49.2.3.4", "1007")
	got := candidateTypes(sym)
	if !strings.Contains(got, "SYMMETRIC NAT suspected") || strings.Contains(got, "49.2") || strings.Contains(got, "172.31") {
		t.Fatalf("symmetric summary (and no addresses): %q", got)
	}
	if candidateTypes("v=0\r\n") != "none" {
		t.Fatal("no candidates")
	}
}
