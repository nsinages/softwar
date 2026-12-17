package main

// SDP rules of contract §5, the same checks the website applies (api/_lib/rtc.js validateSdp).
// The service checks the browser's offer before using it and its own answer before sending it,
// so a Pion change can never make the website refuse our answer silently.

import (
	"errors"
	"regexp"
	"strings"
)

const maxSDPBytes = 16384
const maxCandidates = 64

var (
	sdpPrintableRx   = regexp.MustCompile(`^[\x20-\x7e\r\n]+$`)
	sdpMediaRx       = regexp.MustCompile(`^m=application \d{1,5} UDP/DTLS/SCTP webrtc-datachannel$`)
	sdpFingerprintRx = regexp.MustCompile(`(?i)^a=fingerprint:sha-256 (?:[0-9A-F]{2}:){31}[0-9A-F]{2}$`)
	sdpUfragRx       = regexp.MustCompile(`^a=ice-ufrag:[\x21-\x7e]{4,256}$`)
	sdpPwdRx         = regexp.MustCompile(`^a=ice-pwd:[\x21-\x7e]{22,256}$`)
	sdpSctpPortRx    = regexp.MustCompile(`^a=sctp-port:\d{1,5}$`)
	sdpCandidateRx   = regexp.MustCompile(`(?i)^a=candidate:[A-Za-z0-9+/]{1,32} \d{1,3} (udp|tcp) \d{1,10} [A-Za-z0-9.:_-]{1,253} \d{1,5} typ (host|srflx|prflx|relay)( .*)?$`)
)

// validateSDP checks an offer ("offer") or an answer ("answer"). It returns a short reason on failure.
func validateSDP(sdp, kind string) error {
	bad := func(why string) error { return errors.New(why) }
	if len(sdp) < 40 {
		return bad("missing")
	}
	if len(sdp) > maxSDPBytes {
		return bad("too large")
	}
	if !sdpPrintableRx.MatchString(sdp) {
		return bad("not plain text")
	}
	var lines []string
	for _, l := range strings.Split(strings.ReplaceAll(sdp, "\r\n", "\n"), "\n") {
		if l != "" {
			lines = append(lines, l)
		}
	}
	if len(lines) == 0 || lines[0] != "v=0" {
		return bad("not an SDP")
	}
	var media, fps, setups, cands []string
	ufrag, pwd, sctp := false, false, false
	for _, l := range lines {
		switch {
		case strings.HasPrefix(l, "m="):
			media = append(media, l)
		case strings.HasPrefix(strings.ToLower(l), "a=fingerprint:"):
			fps = append(fps, l)
		case strings.HasPrefix(l, "a=setup:"):
			setups = append(setups, l[len("a=setup:"):])
		case strings.HasPrefix(l, "a=candidate:"):
			cands = append(cands, l)
		}
		ufrag = ufrag || sdpUfragRx.MatchString(l)
		pwd = pwd || sdpPwdRx.MatchString(l)
		sctp = sctp || sdpSctpPortRx.MatchString(l)
	}
	if len(media) != 1 || !sdpMediaRx.MatchString(media[0]) {
		return bad("only one data channel is allowed")
	}
	okFP := false
	for _, f := range fps {
		okFP = okFP || sdpFingerprintRx.MatchString(f)
	}
	if len(fps) == 0 || len(fps) > 3 || !okFP {
		return bad("DTLS fingerprint")
	}
	if !ufrag {
		return bad("ice-ufrag")
	}
	if !pwd {
		return bad("ice-pwd")
	}
	if !sctp {
		return bad("sctp-port")
	}
	want := map[string]bool{"actpass": kind == "offer", "active": kind == "answer", "passive": kind == "answer"}
	if len(setups) != 1 || !want[setups[0]] {
		return bad("DTLS role")
	}
	if len(cands) > maxCandidates {
		return bad("too many candidates")
	}
	udp := 0
	for _, c := range cands {
		m := sdpCandidateRx.FindStringSubmatch(c)
		if m == nil {
			return bad("candidate")
		}
		if strings.EqualFold(m[2], "relay") {
			return bad("relay (TURN) candidates are not allowed")
		}
		if strings.EqualFold(m[1], "udp") {
			udp++
		}
	}
	if udp == 0 {
		return bad("no UDP candidates")
	}
	return nil
}

// candidateTypes summarises the candidate TYPES of an SDP for logs ("host×2 srflx×1"); never addresses.
// candidateTypes summarises candidates for the log: counts per type (ASCII, journald-safe) and, when a
// side shows more distinct public ports than local sockets, a symmetric-NAT note. One local socket asks
// every STUN server; a hole-punchable router gives it ONE public port, a symmetric one a port per
// server. Addresses themselves are never logged.
func candidateTypes(sdp string) string {
	counts := map[string]int{}
	order := []string{"host", "srflx", "prflx", "relay"}
	hostEP, srflxEP, srflxPorts := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, l := range strings.Split(strings.ReplaceAll(sdp, "\r\n", "\n"), "\n") {
		l = strings.TrimSpace(l)
		m := sdpCandidateRx.FindStringSubmatch(l)
		if m == nil {
			continue
		}
		typ := strings.ToLower(m[2])
		counts[typ]++
		if f := strings.Fields(l); len(f) >= 6 {
			ep := f[4] + " " + f[5]
			switch typ {
			case "host":
				hostEP[ep] = true
			case "srflx":
				srflxEP[ep] = true
				srflxPorts[f[5]] = true
			}
		}
	}
	var parts []string
	for _, t := range order {
		if counts[t] > 0 {
			parts = append(parts, t+"x"+itoa(counts[t]))
		}
	}
	if len(parts) == 0 {
		return "none"
	}
	out := strings.Join(parts, " ")
	if len(srflxEP) > 0 {
		out += "; public ports " + itoa(len(srflxPorts))
		if len(hostEP) > 0 && len(srflxEP) > len(hostEP) {
			out += " > local sockets " + itoa(len(hostEP)) + ": SYMMETRIC NAT suspected"
		}
	}
	return out
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for ; n > 0; n /= 10 {
		b = append([]byte{byte('0' + n%10)}, b...)
	}
	return string(b)
}
