package main

// "phase0 receive": the Pi side of the Phase 0 experiment.
//
// It answers ONE WebRTC offer pasted by hand, accepts the DataChannel "ns-v1", speaks the
// framing from docs/WEBRTC-CONTRACT.md §4, and imitates the work receiver.py does for each
// 4 MiB chunk: AES-256-GCM decrypt, SHA-256, write to the SD card, fsync. It never talks to
// receiver.py, the website or any N-Signage service, and uses only the throwaway key from the
// offer token. It prints throughput, CPU, memory, MPV CPU and temperature every second and
// saves a summary in results/.

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

const (
	maxRequestBody  = 8*1024*1024 + 16 // receiver.py MAX_CHUNK + GCM tag
	maxResponseBody = 16*1024*1024 + 64*1024
	idleTimeout     = 60 * time.Second
	helloTimeout    = 5 * time.Second
	freeMargin      = 200 * 1000 * 1000
	gateMBps        = 3.0
	gateRSSMB       = 128.0
)

var (
	chunkPathRx  = regexp.MustCompile(`^/v1/transfers/([A-Za-z0-9_-]{22})/chunks/(\d{1,7})$`)
	statusPathRx = regexp.MustCompile(`^/v1/transfers/([A-Za-z0-9_-]{22})$`)
	runIDRx      = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)
	sessionIDRx  = regexp.MustCompile(`^[A-Za-z0-9-]{8,64}$`)
)

type reqHead struct {
	Method     string            `json:"method"`
	Path       string            `json:"path"`
	Headers    map[string]string `json:"headers"`
	BodyLength int               `json:"bodyLength"`
}

type request struct {
	id       uint32
	head     reqHead
	body     []byte
	got      int
	complete bool
}

type session struct {
	offer  offerToken
	aead   cipher.AEAD
	out    *os.File
	fsync  bool
	st     *stats
	finish func(string)
	dc     *webrtc.DataChannel // set once, before any message handler runs

	mu        sync.Mutex
	helloDone bool
	lastReqID uint32
	cur       *request
	buf       []byte // one body buffer, reused: only one request is in flight
	idle      *time.Timer

	work chan *request

	// owned by the worker goroutine
	nextIndex   int
	plainBytes  int64
	chunkHashes []byte
	verified    atomic.Bool
}

func runReceive(args []string) {
	fl := flag.NewFlagSet("receive", flag.ExitOnError)
	base := executableDir()
	dataDir := fl.String("data", filepath.Join(base, "data"), "folder for the temporary test file (keep it on the SD card, not in /tmp)")
	resultsDir := fl.String("results", filepath.Join(base, "results"), "folder for the summary JSON")
	doFsync := fl.Bool("fsync", true, "fsync after every chunk, as receiver.py does")
	keep := fl.Bool("keep", false, "keep the received test file after the run")
	watch := fl.String("watch", "mpv", "process name whose CPU use is shown (read-only, from /proc); empty to disable")
	sctpBuf := fl.Uint("sctp-recv-buffer", 0, "SCTP receive buffer in bytes (0 = Pion default)")
	connectTimeout := fl.Duration("connect-timeout", 5*time.Minute, "give up if the channel is not open within this time")
	fl.Parse(args)

	fmt.Printf("N-Signage WebRTC Phase 0 receiver %s (test only; not connected to any N-Signage service)\n\n", version)
	fmt.Println("Paste the OFFER from the test page, then press Enter on an empty line:")
	text, err := readPasted()
	if err != nil {
		log.Fatalf("reading the offer: %v", err)
	}
	var offer offerToken
	if err := decodeToken(text, &offer); err != nil {
		log.Fatalf("offer: %v", err)
	}
	key, err := validateOffer(&offer)
	if err != nil {
		log.Fatalf("offer refused: %v", err)
	}
	fmt.Printf("\nOffer accepted: run %s, %.0f MB, STUN servers %d, browser candidates: %s\n",
		offer.RunID, float64(offer.Size)/1e6, len(offer.ICE), candidateSummary(offer.SDP))

	block, _ := aes.NewCipher(key)
	aead, _ := cipher.NewGCM(block)

	if err := os.MkdirAll(*dataDir, 0o700); err != nil {
		log.Fatalf("data folder: %v", err)
	}
	if free, err := freeBytes(*dataDir); err == nil && free < uint64(offer.Size)+freeMargin {
		log.Fatalf("not enough free space in %s: %.0f MB free, need %.0f MB (test size + 200 MB margin)",
			*dataDir, float64(free)/1e6, float64(offer.Size+freeMargin)/1e6)
	}
	outPath := filepath.Join(*dataDir, "phase0-"+offer.RunID+".bin")
	out, err := os.OpenFile(outPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		log.Fatalf("test file: %v", err)
	}
	defer func() {
		out.Close()
		if !*keep {
			os.Remove(outPath)
		}
	}()

	se := webrtc.SettingEngine{}
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeQueryOnly) // resolve the browser's *.local host candidates
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	if *sctpBuf > 0 {
		se.SetSCTPMaxReceiveBufferSize(uint32(*sctpBuf))
	}
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	cfg := webrtc.Configuration{}
	if len(offer.ICE) > 0 {
		cfg.ICEServers = []webrtc.ICEServer{{URLs: offer.ICE}}
	}
	pc, err := api.NewPeerConnection(cfg)
	if err != nil {
		log.Fatalf("peer connection: %v", err)
	}

	done := make(chan struct{})
	var once sync.Once
	var endReason string
	finish := func(reason string) { once.Do(func() { endReason = reason; close(done) }) }

	st := &stats{}
	s := &session{offer: offer, aead: aead, out: out, fsync: *doFsync, st: st, finish: finish, work: make(chan *request, 4)}
	s.idle = time.AfterFunc(time.Hour, func() { finish("idle for 60 s (no request)") })
	s.idle.Stop()
	go s.worker()

	var opened atomic.Bool
	var pair pairInfo
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		log.Printf("connection state: %s", state)
		if state == webrtc.PeerConnectionStateFailed {
			finish("connection failed (ICE or DTLS)")
		}
	})
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() != "ns-v1" || opened.Load() || s.dc != nil {
			log.Printf("refusing an extra or unknown DataChannel %q", dc.Label())
			dc.Close()
			return
		}
		s.dc = dc
		dc.OnOpen(func() {
			opened.Store(true)
			pair = selectedPair(pc)
			log.Printf("DataChannel open: %s", pair)
			s.idle.Reset(idleTimeout)
			time.AfterFunc(helloTimeout, func() {
				s.mu.Lock()
				ok := s.helloDone
				s.mu.Unlock()
				if !ok {
					finish("no HELLO from the browser within 5 s")
				}
			})
			go st.run(done, *watch)
		})
		dc.OnMessage(s.onMessage)
		dc.OnClose(func() { finish("the browser closed the channel") })
	})

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP}); err != nil {
		log.Fatalf("offer SDP: %v", err)
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		log.Fatalf("answer: %v", err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		log.Fatalf("answer: %v", err)
	}
	select {
	case <-gathered:
	case <-time.After(3 * time.Second):
		log.Printf("candidate gathering took over 3 s; sending the candidates found so far")
	}
	tok, err := encodeToken(answerToken{V: 1, SDP: pc.LocalDescription().SDP})
	if err != nil {
		log.Fatalf("answer token: %v", err)
	}
	fmt.Printf("\nPi candidates: %s\n", candidateSummary(pc.LocalDescription().SDP))
	fmt.Println("\nCopy ALL lines of the ANSWER below into the test page, then click Connect:")
	fmt.Println()
	fmt.Println(tok)
	fmt.Println()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() { <-sig; finish("interrupted (Ctrl+C)") }()
	time.AfterFunc(*connectTimeout, func() {
		if !opened.Load() {
			finish(fmt.Sprintf("the channel did not open within %s", *connectTimeout))
		}
	})

	<-done
	s.idle.Stop()
	pc.Close()
	log.Printf("run ended: %s", endReason)

	sum := st.summarize(endReason, pair, *watch, *doFsync, s)
	printSummary(sum)
	if path, err := writeResult(*resultsDir, sum); err != nil {
		log.Printf("could not save the summary: %v", err)
	} else {
		fmt.Printf("Summary saved to %s\n", path)
	}
}

func validateOffer(o *offerToken) ([]byte, error) {
	if o.V != 1 {
		return nil, errors.New("unsupported token version")
	}
	if !runIDRx.MatchString(o.RunID) || !sessionIDRx.MatchString(o.SessionID) {
		return nil, errors.New("bad run or session id")
	}
	key, err := base64.RawURLEncoding.DecodeString(o.Key)
	if err != nil || len(key) != 32 {
		return nil, errors.New("the test key must be 32 bytes")
	}
	if o.Size <= 0 || o.Size > 2_000_000_000 {
		return nil, errors.New("test size must be between 1 byte and 2 GB")
	}
	if len(o.ICE) > 4 {
		return nil, errors.New("too many STUN servers")
	}
	for _, u := range o.ICE {
		if !strings.HasPrefix(u, "stun:") {
			return nil, fmt.Errorf("only stun: servers are allowed, not %q", u)
		}
	}
	if len(o.SDP) > 16384 || !strings.HasPrefix(o.SDP, "v=0") {
		return nil, errors.New("SDP missing or larger than 16 KiB")
	}
	mLines := 0
	for _, line := range strings.Split(o.SDP, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "m=") {
			mLines++
			if !strings.HasPrefix(line, "m=application ") || !strings.Contains(line, "webrtc-datachannel") {
				return nil, errors.New("SDP must contain only a DataChannel (no audio or video)")
			}
		}
		if strings.HasPrefix(line, "a=candidate:") && strings.Contains(line, " typ relay") {
			return nil, errors.New("relay (TURN) candidates are not allowed")
		}
	}
	if mLines != 1 {
		return nil, errors.New("SDP must contain exactly one m= section")
	}
	return key, nil
}

// candidateSummary counts candidate types in an SDP without revealing any address.
func candidateSummary(sdp string) string {
	counts := map[string]int{}
	mdns, tcp := 0, 0
	for _, line := range strings.Split(sdp, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "a=candidate:") {
			continue
		}
		f := strings.Fields(line)
		if len(f) >= 8 {
			counts[f[7]]++
			if strings.EqualFold(f[2], "tcp") {
				tcp++
			}
			if strings.HasSuffix(f[4], ".local") {
				mdns++
			}
		}
	}
	if len(counts) == 0 {
		return "none"
	}
	parts := []string{}
	for _, t := range []string{"host", "srflx", "prflx", "relay"} {
		if counts[t] > 0 {
			parts = append(parts, fmt.Sprintf("%s=%d", t, counts[t]))
		}
	}
	if mdns > 0 {
		parts = append(parts, fmt.Sprintf("(mDNS hosts=%d)", mdns))
	}
	if tcp > 0 {
		parts = append(parts, fmt.Sprintf("(tcp=%d, ignored)", tcp))
	}
	return strings.Join(parts, " ")
}

type pairInfo struct{ Local, Remote, Protocol string }

func (p pairInfo) String() string {
	if p.Local == "" {
		return "candidate pair unknown"
	}
	return fmt.Sprintf("Pi %s ↔ browser %s over %s", p.Local, p.Remote, p.Protocol)
}

func selectedPair(pc *webrtc.PeerConnection) pairInfo {
	sctp := pc.SCTP()
	if sctp == nil || sctp.Transport() == nil || sctp.Transport().ICETransport() == nil {
		return pairInfo{}
	}
	p, err := sctp.Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || p == nil || p.Local == nil || p.Remote == nil {
		return pairInfo{}
	}
	return pairInfo{Local: p.Local.Typ.String(), Remote: p.Remote.Typ.String(), Protocol: p.Local.Protocol.String()}
}

// ---------------------------------------------------------------------------
// DataChannel protocol
// ---------------------------------------------------------------------------

func (s *session) send(typ, flags byte, id uint32, payload []byte) {
	if err := s.dc.Send(encodeFrame(typ, flags, id, payload)); err != nil {
		log.Printf("send failed: %v", err)
	}
}

func (s *session) sendError(id uint32, reason, message string, fatal bool) {
	data, _ := json.Marshal(map[string]any{"reason": reason, "message": message, "fatal": fatal})
	s.send(tError, 0, id, data)
	if fatal {
		log.Printf("protocol error %s: %s", reason, message)
		s.finish("protocol error: " + reason)
	}
}

func (s *session) onMessage(msg webrtc.DataChannelMessage) {
	if msg.IsString {
		s.sendError(0, "protocol", "text messages are not allowed", true)
		return
	}
	typ, flags, id, payload, err := decodeFrame(msg.Data)
	if err != nil {
		s.sendError(0, "bad-frame", err.Error(), true)
		return
	}
	switch typ {
	case tPing:
		if len(payload) != 8 {
			s.sendError(0, "bad-frame", "PING must carry 8 bytes", true)
			return
		}
		s.send(tPong, 0, 0, payload)
	case tPong:
	case tHello:
		s.onHello(payload)
	case tReqHead:
		s.onReqHead(id, payload)
	case tReqBody:
		s.onReqBody(id, flags, payload)
	case tCancel:
		s.onCancel(id)
	case tError:
		log.Printf("the browser reported an error: %s", payload)
	default:
		s.sendError(0, "protocol", fmt.Sprintf("frame type 0x%02x is not sent by browsers", typ), true)
	}
}

func (s *session) onHello(payload []byte) {
	var h struct {
		Proto     int    `json:"proto"`
		SessionID string `json:"sessionId"`
		Client    string `json:"client"`
	}
	if len(payload) > 1024 || json.Unmarshal(payload, &h) != nil || h.Proto != 1 {
		s.sendError(0, "protocol", "bad HELLO", true)
		return
	}
	if h.SessionID != s.offer.SessionID {
		s.sendError(0, "session-mismatch", "HELLO is for another session", true)
		return
	}
	s.mu.Lock()
	s.helloDone = true
	s.mu.Unlock()
	reply, _ := json.Marshal(map[string]any{
		"proto": 1, "service": "n-signage-p2p-phase0", "version": version, "sessionId": s.offer.SessionID,
		"deviceId": "phase0-test",
		"receiver": map[string]string{"service": "phase0-sink", "version": version, "fingerprint": "phase0"},
		"maxFrame": maxFrame, "maxRequestBody": maxRequestBody, "maxResponseBody": maxResponseBody,
	})
	s.send(tHello, 0, 0, reply)
	log.Printf("HELLO from %s", h.Client)
}

func validateHead(h reqHead) (reason, message string) {
	switch h.Method {
	case "GET":
		if h.Path != "/v1/health" && !statusPathRx.MatchString(h.Path) {
			return "bad-path", "path not allowed"
		}
		if h.BodyLength != 0 {
			return "bad-length", "GET must not have a body"
		}
	case "PUT":
		if !chunkPathRx.MatchString(h.Path) {
			return "bad-path", "path not allowed"
		}
		if h.BodyLength < 16 || h.BodyLength > maxRequestBody {
			return "body-too-large", "body length out of range"
		}
	default:
		return "bad-method", "only GET and PUT are allowed"
	}
	for k, v := range h.Headers {
		if k != "authorization" && k != "x-ns-epk" && k != "content-type" {
			return "bad-header", "header not allowed: " + k
		}
		if len(v) > 4096 {
			return "bad-header", "header value too long"
		}
		for i := 0; i < len(v); i++ {
			if v[i] < 0x20 || v[i] > 0x7e {
				return "bad-header", "header value must be printable ASCII"
			}
		}
	}
	return "", ""
}

func (s *session) onReqHead(id uint32, payload []byte) {
	s.mu.Lock()
	if !s.helloDone {
		s.mu.Unlock()
		s.sendError(0, "hello-required", "request before HELLO", true)
		return
	}
	if id == 0 || id <= s.lastReqID {
		s.mu.Unlock()
		s.sendError(0, "bad-reqid", "request ids must increase", true)
		return
	}
	s.lastReqID = id
	if s.cur != nil {
		s.mu.Unlock()
		s.sendError(id, "busy", "another request is in flight", false)
		return
	}
	var h reqHead
	if len(payload) > 8192 || json.Unmarshal(payload, &h) != nil {
		s.mu.Unlock()
		s.sendError(0, "protocol", "bad request head", true)
		return
	}
	if reason, message := validateHead(h); reason != "" {
		s.mu.Unlock()
		s.sendError(id, reason, message, false)
		return
	}
	r := &request{id: id, head: h}
	s.cur = r
	s.idle.Reset(idleTimeout)
	if h.BodyLength == 0 {
		r.complete = true
		s.mu.Unlock()
		s.work <- r
		return
	}
	if cap(s.buf) < h.BodyLength {
		s.buf = make([]byte, h.BodyLength)
	}
	r.body = s.buf[:h.BodyLength]
	s.mu.Unlock()
}

func (s *session) onReqBody(id uint32, flags byte, payload []byte) {
	s.mu.Lock()
	r := s.cur
	if r == nil || r.id != id {
		known := id != 0 && id <= s.lastReqID
		s.mu.Unlock()
		if !known {
			s.sendError(0, "bad-reqid", "body for an unknown request", true)
		} // else: the rest of a refused, answered or cancelled request: discard
		return
	}
	if len(payload) == 0 || r.complete || r.got+len(payload) > len(r.body) {
		s.mu.Unlock()
		s.sendError(0, "body-length", "more body bytes than bodyLength", true)
		return
	}
	copy(r.body[r.got:], payload)
	r.got += len(payload)
	s.st.addNet(len(payload))
	if flags&flagEnd == 0 {
		s.mu.Unlock()
		return
	}
	if r.got != len(r.body) {
		s.mu.Unlock()
		s.sendError(0, "body-length", "body shorter than bodyLength", true)
		return
	}
	r.complete = true
	s.mu.Unlock()
	s.work <- r
}

func (s *session) onCancel(id uint32) {
	s.mu.Lock()
	if s.cur != nil && s.cur.id == id && !s.cur.complete {
		s.cur = nil
	}
	s.mu.Unlock()
}

func (s *session) worker() {
	for r := range s.work {
		status, body := s.handle(r)
		s.mu.Lock()
		if s.cur == r {
			s.cur = nil
		}
		s.mu.Unlock()
		data, _ := json.Marshal(body)
		head, _ := json.Marshal(map[string]any{
			"status": status, "headers": map[string]string{"content-type": "application/json"}, "bodyLength": len(data),
		})
		s.send(tResHead, 0, r.id, head)
		s.send(tResBody, flagEnd, r.id, data)
	}
}

// handle imitates receiver.py's work for one request. It runs on the worker goroutine only.
func (s *session) handle(r *request) (int, map[string]any) {
	path := r.head.Path
	if path == "/v1/health" {
		return 200, map[string]any{"ok": true, "service": "n-signage-p2p-phase0", "version": version, "fingerprint": "phase0", "originAllowed": true}
	}
	if m := statusPathRx.FindStringSubmatch(path); m != nil {
		if m[1] != s.offer.RunID {
			return 404, map[string]any{"ok": false, "reason": "not-found"}
		}
		digest := sha256.Sum256(s.chunkHashes)
		if s.nextIndex > 0 {
			s.verified.Store(true)
		}
		return 200, map[string]any{"ok": true, "nextIndex": s.nextIndex, "receivedBytes": s.plainBytes,
			"chunks": s.nextIndex, "digest": hex.EncodeToString(digest[:])}
	}
	m := chunkPathRx.FindStringSubmatch(path)
	if m == nil || m[1] != s.offer.RunID {
		return 404, map[string]any{"ok": false, "reason": "not-found"}
	}
	idx, _ := strconv.Atoi(m[2])
	if idx != s.nextIndex {
		return 409, map[string]any{"ok": false, "reason": "out-of-order", "nextIndex": s.nextIndex}
	}
	nonce := make([]byte, 12)
	binary.BigEndian.PutUint32(nonce[8:], uint32(idx))
	aad := []byte(fmt.Sprintf("phase0|%s|%d", s.offer.RunID, idx))
	plain, err := s.aead.Open(r.body[:0], nonce, r.body, aad)
	if err != nil {
		return 400, map[string]any{"ok": false, "reason": "decrypt-failed"}
	}
	sum := sha256.Sum256(plain)
	s.chunkHashes = append(s.chunkHashes, sum[:]...)
	if _, err := s.out.Write(plain); err != nil {
		log.Printf("write failed: %v", err)
		return 507, map[string]any{"ok": false, "reason": "write-failed"}
	}
	if s.fsync {
		if err := s.out.Sync(); err != nil {
			log.Printf("fsync failed: %v", err)
		}
	}
	s.nextIndex++
	s.plainBytes += int64(len(plain))
	s.st.chunkDone()
	return 200, map[string]any{"ok": true, "nextIndex": s.nextIndex, "receivedBytes": s.plainBytes}
}

func executableDir() string {
	exe, err := os.Executable()
	if err != nil {
		return "."
	}
	return filepath.Dir(exe)
}
