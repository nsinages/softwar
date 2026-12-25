package main

// One browser connection: Pion peer (vanilla ICE answer, STUN only) + the "ns-upload/1" protocol
// on DataChannel "ns-upload-1" (contract §6). At most one file transfer at a time per connection.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

const (
	gatherTimeout  = 5 * time.Second
	connectTimeout = 30 * time.Second // DataChannel open after answering
	helloTimeout   = 10 * time.Second // browser HELLO after open
	idleTimeout    = 60 * time.Second // no file-start / DATA
	storageMargin  = 64 * 1024 * 1024
	ackMax         = 1024 * 1024

)

// statusEvery keeps the browser's 180 s result timer alive during long processing (a var for tests).
var statusEvery = 20 * time.Second

var (
	sha256Rx = regexp.MustCompile(`^[a-f0-9]{64}$`)
	mimeRx   = regexp.MustCompile(`^[a-z]+/[a-z0-9.+-]{1,60}$`)
	// what the Pi's media API accepts (shared/mediaTypes.js); the offer's list may narrow it
	builtinExtensions = []string{"jpg", "jpeg", "png", "gif", "bmp", "webp", "mp4", "m4v", "mov", "mkv", "webm", "avi", "yt"} // yt = YouTube link (small JSON), the Pi downloads the video
)

type transfer struct {
	xfer      uint32
	name      string
	mime      string
	sha       string
	size      int64
	file      *os.File
	path      string
	h         hash.Hash
	received  int64
	acked     int64
	seq       uint32
	finishing bool // END received; verifying / forwarding to the media API
	cancel    context.CancelFunc
	ingest    bool // the media API takes the file over by name
	started   time.Time
	discarded sync.Once
	// striped (lanes): DATA frame seq is the frame index, placed at seq × per; any order, any lane
	striped  bool
	per      int64
	got      []bool
	complete bool
	smu      sync.Mutex // striped receive state (frames arrive from several goroutines)
}

type peer struct {
	s  *service
	o  offer
	id string // short session id for logs
	pc *webrtc.PeerConnection

	sendMu sync.Mutex
	mu     sync.Mutex
	dc     *webrtc.DataChannel
	opened bool
	hello  bool
	closed bool
	// counters for the website report
	files    int
	bytes    int64
	maxFrame int
	cur      *transfer
	dead     map[uint32]bool // transfers ended early: their in-flight DATA frames are ignored
	timers   map[string]*time.Timer
	lanes    map[int]*lane
	// Media-page previews (thumbs.go)
	thumbSem    chan struct{}
	thumbQueued int
	// full file for the preview window (remote.go): one at a time
	mediaCancel context.CancelFunc
	mediaID     int64
}

// stunOnly keeps stun:/stuns: URLs from the offer; TURN is never configured (contract §6.1).
func stunOnly(servers []iceServer) []webrtc.ICEServer {
	var urls []string
	for _, s := range servers {
		for _, u := range s.urls() {
			if strings.HasPrefix(u, "stun:") || strings.HasPrefix(u, "stuns:") {
				urls = append(urls, u)
			}
		}
	}
	if len(urls) == 0 {
		return nil
	}
	return []webrtc.ICEServer{{URLs: urls}}
}

// sanitizeAnswer drops candidate lines the website would refuse (e.g. link-local IPv6 with a
// zone, TCP), so one odd interface never costs the whole connection.
func sanitizeAnswer(sdp string) string {
	lines := strings.Split(sdp, "\r\n")
	out := lines[:0]
	for _, l := range lines {
		if strings.HasPrefix(l, "a=candidate:") {
			m := sdpCandidateRx.FindStringSubmatch(l)
			if m == nil || !strings.EqualFold(m[1], "udp") || strings.EqualFold(m[2], "relay") {
				continue
			}
		}
		out = append(out, l)
	}
	return strings.Join(out, "\r\n")
}

// srflxOnly (TEST ONLY, NSIGNAGE_RTC_TEST_SRFLX_ONLY=1): drop host candidates on both sides so the
// connection can only form through the router's public (STUN-discovered) addresses, i.e. by UDP
// hole punching, even when both peers run on one machine. Never set on a real Pi.
var srflxOnly = os.Getenv("NSIGNAGE_RTC_TEST_SRFLX_ONLY") == "1"

func keepPublicCandidates(sdp string) string {
	lines := strings.Split(sdp, "\r\n")
	out := lines[:0]
	for _, l := range lines {
		if strings.HasPrefix(l, "a=candidate:") && strings.Contains(l, " typ host") {
			continue
		}
		out = append(out, l)
	}
	return strings.Join(out, "\r\n")
}

// browsers hide their LAN address behind *.local names: resolve them (same-LAN fallback)
var mdnsMode = ice.MulticastDNSModeQueryOnly

func (s *service) newPeer(o offer) (*peer, string, error) {
	pc, err := newPion(o.ICEServers, 4*1024*1024) // throughput over long-RTT internet paths
	if err != nil {
		return nil, "", err
	}
	p := &peer{s: s, o: o, id: short(o.SessionID), pc: pc, maxFrame: maxFrame, dead: map[uint32]bool{}, timers: map[string]*time.Timer{}, lanes: map[int]*lane{}}
	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		switch st {
		case webrtc.PeerConnectionStateConnected:
			pair := selectedPair(pc)
			logf("session %s: connected (%s)", p.id, pair)
		case webrtc.PeerConnectionStateFailed:
			p.mu.Lock()
			opened := p.opened
			p.mu.Unlock()
			if opened {
				p.close("connection-lost", false)
			} else {
				p.close("nat-traversal-failed", false)
			}
		case webrtc.PeerConnectionStateClosed:
			p.close("closed", false)
		}
	})
	pc.OnDataChannel(p.onDataChannel)
	sdp, err := answerOffer(pc, o.OfferSDP)
	if err != nil {
		pc.Close()
		return nil, "", fmt.Errorf("offer: %w", err)
	}
	s.mu.Lock()
	s.peers[o.SessionID] = p
	s.mu.Unlock()
	return p, sdp, nil
}

// answered starts the connection deadlines once the website accepted our answer.
func (p *peer) answered() {
	p.after("connect", connectTimeout, func() {
		p.mu.Lock()
		open := p.opened
		p.mu.Unlock()
		if !open {
			p.close("connect-timeout", false)
		}
	})
	if left := time.Until(time.UnixMilli(p.o.ValidUntil)); p.o.ValidUntil > 0 {
		if left < time.Second {
			left = time.Second
		}
		p.after("lifetime", left, func() { p.closeWhenDone("session-expired") })
	}
}

// after (re)arms a named timer.
func (p *peer) after(name string, d time.Duration, fn func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	if t := p.timers[name]; t != nil {
		t.Stop()
	}
	p.timers[name] = time.AfterFunc(d, fn)
}

func (p *peer) stopTimer(name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if t := p.timers[name]; t != nil {
		t.Stop()
		delete(p.timers, name)
	}
}

func (p *peer) touch() { p.after("idle", idleTimeout, func() { p.closeWhenIdle("idle") }) }

// closeWhenIdle never interrupts a verified file that is being handed to the media API.
func (p *peer) closeWhenIdle(reason string) {
	p.mu.Lock()
	busy := p.cur != nil && p.cur.finishing
	p.mu.Unlock()
	if busy {
		p.after("idle", 10*time.Second, func() { p.closeWhenIdle(reason) })
		return
	}
	p.sendCtrl(0, map[string]any{"t": "bye", "reason": reason})
	p.drain()
	p.close(reason, false)
}

// closeWhenDone (session lifetime) lets the file on its way finish: a large one may take longer than
// the session. A transfer that stops moving is still ended by the idle timer.
func (p *peer) closeWhenDone(reason string) {
	p.mu.Lock()
	busy := p.cur != nil
	p.mu.Unlock()
	if busy {
		p.after("lifetime", 5*time.Second, func() { p.closeWhenDone(reason) })
		return
	}
	p.closeWhenIdle(reason)
}

func (p *peer) onDataChannel(dc *webrtc.DataChannel) {
	reliable := dc.Ordered() && dc.MaxRetransmits() == nil && dc.MaxPacketLifeTime() == nil
	if dc.Label() != channelLabel || !reliable {
		logf("session %s: refused DataChannel %q", p.id, dc.Label())
		_ = dc.Close()
		return
	}
	p.mu.Lock()
	second := p.dc != nil
	if !second {
		p.dc = dc
	}
	p.mu.Unlock()
	if second {
		p.close("protocol", false)
		return
	}
	dc.OnOpen(func() {
		p.mu.Lock()
		p.opened = true
		p.mu.Unlock()
		p.stopTimer("connect")
		p.after("hello", helloTimeout, func() {
			// the browser's hello can be handled before this timer is set: check, never cut a working connection
			p.mu.Lock()
			said := p.hello
			p.mu.Unlock()
			if !said {
				p.close("hello-timeout", false)
			}
		})
	})
	dc.OnMessage(p.onMessage)
	dc.OnClose(func() { p.close("channel-closed", false) })
}

func (p *peer) send(b []byte) {
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	p.mu.Lock()
	dc := p.dc
	p.mu.Unlock()
	if dc != nil && dc.ReadyState() == webrtc.DataChannelStateOpen {
		_ = dc.Send(b)
	}
}

func (p *peer) sendCtrl(xfer uint32, msg map[string]any) {
	b, err := encodeCtrl(xfer, msg)
	if err == nil {
		p.send(b)
	}
}

func (p *peer) fatal(reason, message string) {
	logf("session %s: protocol error %s", p.id, reason)
	p.sendCtrl(0, map[string]any{"t": "error", "reason": reason, "message": message, "fatal": true})
	p.drain()
	p.close(reason, false)
}

// drain waits (≤ 1 s) until a last message (error, bye) has left the SCTP buffer, so the browser
// receives the reason instead of only seeing the connection close.
func (p *peer) drain() {
	p.mu.Lock()
	dc := p.dc
	p.mu.Unlock()
	if dc == nil {
		return
	}
	for deadline := time.Now().Add(time.Second); time.Now().Before(deadline) && dc.BufferedAmount() > 0; {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(150 * time.Millisecond) // the last SCTP packet's acknowledgement
}

func (p *peer) onMessage(m webrtc.DataChannelMessage) {
	if m.IsString {
		p.fatal("protocol", "text messages are not allowed")
		return
	}
	p.mu.Lock()
	limit, hello := p.maxFrame, p.hello
	p.mu.Unlock()
	f, perr := decodeFrame(m.Data, limit)
	if perr != nil {
		p.fatal(perr.reason, perr.msg)
		return
	}
	if !hello {
		if f.typ != tCtrl || f.xfer != 0 || f.t() != "hello" {
			p.fatal("hello-required", "the first message must be hello")
			return
		}
		p.onHello(f.msg)
		return
	}
	switch {
	case f.typ == tCtrl && f.xfer == 0:
		p.onConnCtrl(f.msg)
	case f.typ == tCtrl:
		p.onFileCtrl(f.xfer, f.msg)
	default:
		p.onData(f)
	}
}

func (p *peer) onHello(m map[string]any) {
	if v, ok := integer(m, "proto"); !ok || v != protocolV {
		p.fatal("protocol", "unsupported protocol")
		return
	}
	if sid, _ := str(m, "sessionId"); !strings.EqualFold(sid, p.o.SessionID) {
		p.fatal("session-mismatch", "hello is for another session")
		return
	}
	frame := maxFrame
	if v, ok := integer(m, "maxFrame"); ok && v >= minFrame && v < maxFrame {
		frame = int(v)
	}
	free, _ := p.s.freeFn(p.s.cfg.mediaDir)
	p.mu.Lock()
	p.hello, p.maxFrame = true, frame
	p.mu.Unlock()
	p.stopTimer("hello")
	p.sendCtrl(0, map[string]any{
		"t": "hello", "proto": protocolV, "service": serviceName, "version": version,
		"deviceId": p.s.deviceID, "sessionId": p.o.SessionID, "proof": p.o.ProofNonce,
		"maxFrame": frame, "maxFileBytes": p.fileLimit(), "freeBytes": free, "window": defaultWindow,
		"lanes": maxLanes, "thumbs": true, "media": true, "freeze": true, "delete": true,
	})
	p.touch()
	logf("session %s: browser verified the session (hello)", p.id)
	go p.s.cloud.report(p.o.SessionID, "connected", "", 0, 0)
}

func (p *peer) fileLimit() int64 {
	if l := p.o.Limits.MaxFileBytes; l > 0 && l < maxFileBytes {
		return l
	}
	return maxFileBytes
}

func (p *peer) onConnCtrl(m map[string]any) {
	switch t, _ := str(m, "t"); t {
	case "ping":
		n, _ := m["n"]
		p.sendCtrl(0, map[string]any{"t": "pong", "n": n})
	case "lane-offer":
		go p.onLaneOffer(m)
	case "thumb-get":
		p.onThumbGet(m)
	case "media-get":
		p.onMediaGet(m)
	case "media-cancel":
		p.onMediaCancel(m)
	case "freeze-get":
		p.onFreeze(m, false)
	case "freeze-set":
		p.onFreeze(m, true)
	case "delete":
		p.onDelete(m)
	case "bye":
		p.close("bye", false)
	case "error":
		if fatal, _ := m["fatal"].(bool); fatal {
			p.close("browser-error", false)
		}
	default: // pong, a repeated hello and unknown messages are ignored (forward compatible)
	}
}

func reject(reason string) map[string]any { return map[string]any{"t": "file-reject", "reason": reason} }

// checkName applies contract §6.5: a plain base name the media API can store.
func checkName(name string) bool {
	if name == "" || len(name) > 200 || strings.HasPrefix(name, ".") || strings.Contains(name, "..") ||
		strings.ContainsAny(name, `/\`) {
		return false
	}
	for _, r := range name {
		if unicode.IsControl(r) || r == '"' {
			return false
		}
	}
	return true
}

func (p *peer) extensionAllowed(name string) bool {
	dot := strings.LastIndexByte(name, '.')
	if dot < 1 || dot == len(name)-1 {
		return false
	}
	ext := strings.ToLower(name[dot+1:])
	allowed := builtinExtensions
	if len(p.o.Limits.Extensions) > 0 {
		allowed = p.o.Limits.Extensions
	}
	inBuiltin, inOffer := false, false
	for _, e := range builtinExtensions {
		inBuiltin = inBuiltin || e == ext
	}
	for _, e := range allowed {
		inOffer = inOffer || strings.EqualFold(e, ext)
	}
	return inBuiltin && inOffer
}

func (p *peer) onFileCtrl(xfer uint32, m map[string]any) {
	switch t, _ := str(m, "t"); t {
	case "file-start":
		p.onFileStart(xfer, m)
	case "cancel":
		p.onCancel(xfer)
	}
}

func (p *peer) onFileStart(xfer uint32, m map[string]any) {
	p.mu.Lock()
	busy, files := p.cur != nil, p.files
	p.mu.Unlock()
	name, _ := str(m, "name")
	size, sizeOK := integer(m, "size")
	sum, _ := str(m, "sha256")
	mime, _ := str(m, "mime")
	if !mimeRx.MatchString(mime) {
		mime = "application/octet-stream"
	}
	switch {
	case busy:
		p.sendCtrl(xfer, reject("busy"))
		return
	case p.o.Limits.MaxFiles > 0 && files >= p.o.Limits.MaxFiles:
		p.sendCtrl(xfer, reject("quota-exceeded"))
		return
	case !checkName(name):
		p.sendCtrl(xfer, reject("invalid-name"))
		return
	case !p.extensionAllowed(name):
		p.sendCtrl(xfer, reject("unsupported-type"))
		return
	case !sizeOK || size < 1 || size > p.fileLimit():
		p.sendCtrl(xfer, reject("too-large"))
		return
	case !sha256Rx.MatchString(sum):
		p.sendCtrl(xfer, reject("protocol"))
		return
	}
	// YouTube links go through /api/upload, which checks them
	ingest := !strings.HasSuffix(strings.ToLower(name), ".yt") && canIngest(p.s.cfg.apiURL)
	need := size
	if !ingest {
		if size > oldAPIMax {
			p.sendCtrl(xfer, reject("too-large"))
			return
		}
		need = 2 * size // the temp copy and the media API's own copy exist at the same time
	}
	if free, err := p.s.freeFn(p.s.cfg.mediaDir); err == nil && uint64(need+storageMargin) > free {
		p.sendCtrl(xfer, reject("insufficient-storage"))
		return
	}
	f, err := os.CreateTemp(p.s.cfg.tmpDir, "rtc-*.part") // mode 0600, outside the media folder
	if err != nil {
		logf("session %s: temp file: %v", p.id, err)
		p.sendCtrl(xfer, map[string]any{"t": "file-reject", "reason": "processing-failed", "message": "The display could not create a temporary file."})
		return
	}
	tr := &transfer{xfer: xfer, name: name, mime: mime, sha: sum, size: size, file: f, path: f.Name(), h: sha256.New(), ingest: ingest, started: time.Now()}
	if striped, _ := m["striped"].(bool); striped {
		p.mu.Lock()
		tr.per = int64(p.maxFrame - dataOverhead)
		p.mu.Unlock()
		tr.striped = true
		tr.got = make([]bool, (size+tr.per-1)/tr.per)
	}
	p.mu.Lock()
	p.cur = tr
	p.mu.Unlock()
	p.touch()
	logf("session %s: receiving file #%d (%d bytes, %s)", p.id, xfer, size, mime)
	p.sendCtrl(xfer, map[string]any{"t": "file-accept", "window": defaultWindow})
}

// fail ends the active transfer without saving anything and tells the browser why.
func (p *peer) fail(tr *transfer, reason, message string) {
	p.mu.Lock()
	if p.cur == tr {
		p.cur = nil
	}
	p.dead[tr.xfer] = true
	p.mu.Unlock()
	discard(tr)
	logf("session %s: file #%d not saved (%s)", p.id, tr.xfer, reason)
	msg := map[string]any{"t": "result", "ok": false, "reason": reason}
	if message != "" {
		msg["message"] = message
	}
	p.sendCtrl(tr.xfer, msg)
	p.touch()
}

// discard deletes the temp file once (callable from the receive loop and from close()).
func discard(tr *transfer) {
	tr.discarded.Do(func() {
		if f := tr.file; f != nil {
			_ = f.Close()
		}
		_ = os.Remove(tr.path)
	})
}

func (p *peer) onCancel(xfer uint32) {
	p.mu.Lock()
	tr := p.cur
	p.mu.Unlock()
	if tr == nil || tr.xfer != xfer {
		return
	}
	p.mu.Lock()
	finishing, cancel := tr.finishing, tr.cancel
	p.mu.Unlock()
	if finishing {
		if cancel != nil {
			cancel() // the forwarding goroutine reports "cancelled"
		}
		return
	}
	p.fail(tr, "cancelled", "")
}

func (p *peer) onData(f frame) {
	p.mu.Lock()
	tr, dead := p.cur, p.dead[f.xfer]
	p.mu.Unlock()
	if dead {
		return // in flight when the transfer ended
	}
	if tr != nil && tr.xfer == f.xfer && tr.striped {
		p.onStripedData(f, true)
		return
	}
	if tr == nil || tr.xfer != f.xfer || tr.finishing {
		p.fatal("protocol", "DATA for no active transfer")
		return
	}
	if f.seq != tr.seq {
		p.fail(tr, "bad-sequence", "")
		return
	}
	tr.seq++
	tr.received += int64(len(f.data))
	if tr.received > tr.size {
		p.fail(tr, "size-mismatch", "")
		return
	}
	if _, err := tr.file.Write(f.data); err != nil {
		if errors.Is(err, syscall.ENOSPC) {
			p.fail(tr, "insufficient-storage", "")
		} else {
			p.fail(tr, "processing-failed", "The display could not write the file.")
		}
		return
	}
	tr.h.Write(f.data)
	p.touch()
	if every := int64(min(defaultWindow/2, ackMax)); tr.received-tr.acked >= every || f.end {
		tr.acked = tr.received
		p.sendCtrl(tr.xfer, map[string]any{"t": "ack", "received": tr.received})
	}
	if f.end {
		p.finishFile(tr)
	}
}

// onStripedData stores one frame of a striped file (main channel or a lane).
func (p *peer) onStripedData(f frame, main bool) {
	p.mu.Lock()
	tr, dead := p.cur, p.dead[f.xfer]
	p.mu.Unlock()
	if dead {
		return
	}
	if tr == nil || tr.xfer != f.xfer || !tr.striped {
		if main {
			p.fatal("protocol", "DATA for no active transfer")
		}
		return // a lane frame for a transfer that just ended
	}
	tr.smu.Lock()
	if tr.complete {
		tr.smu.Unlock()
		return
	}
	idx := int64(f.seq)
	if idx >= int64(len(tr.got)) {
		tr.smu.Unlock()
		p.fail(tr, "size-mismatch", "")
		return
	}
	want := tr.per
	if idx == int64(len(tr.got))-1 {
		want = tr.size - idx*tr.per
	}
	if int64(len(f.data)) != want {
		tr.smu.Unlock()
		p.fail(tr, "bad-sequence", "")
		return
	}
	if tr.got[idx] {
		tr.smu.Unlock()
		return // resent after a lane closed: already stored
	}
	if _, err := tr.file.WriteAt(f.data, idx*tr.per); err != nil {
		tr.smu.Unlock()
		if errors.Is(err, syscall.ENOSPC) {
			p.fail(tr, "insufficient-storage", "")
		} else {
			p.fail(tr, "processing-failed", "The display could not write the file.")
		}
		return
	}
	tr.got[idx] = true
	tr.received += want
	ack := tr.received-tr.acked >= int64(min(defaultWindow/2, ackMax)) || tr.received == tr.size
	if ack {
		tr.acked = tr.received
	}
	received := tr.received
	done := received == tr.size
	tr.complete = done
	tr.smu.Unlock()
	p.touch()
	if ack {
		p.sendCtrl(tr.xfer, map[string]any{"t": "ack", "received": received})
	}
	if done {
		p.finishFile(tr)
	}
}

func (p *peer) finishFile(tr *transfer) {
	if tr.received != tr.size {
		p.fail(tr, "size-mismatch", "")
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	p.mu.Lock()
	tr.finishing, tr.cancel = true, cancel
	p.mu.Unlock()
	p.stopTimer("idle")
	go p.forward(ctx, tr)
}

// verify checks the stored file's SHA-256 and flushes it to the card; returns a reason when it fails.
func verify(ctx context.Context, tr *transfer) (sum, reason, message string) {
	if tr.striped { // frames arrived out of order: hash the stored file
		if _, err := tr.file.Seek(0, io.SeekStart); err != nil {
			return "", "processing-failed", "The display could not read the file back."
		}
		buf := make([]byte, 1024*1024)
		for {
			n, err := tr.file.Read(buf)
			tr.h.Write(buf[:n])
			if ctx.Err() != nil {
				return "", "cancelled", ""
			}
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return "", "processing-failed", "The display could not read the file back."
			}
		}
	}
	sum = hex.EncodeToString(tr.h.Sum(nil))
	if sum != tr.sha {
		return "", "checksum-mismatch", ""
	}
	if err := tr.file.Sync(); err != nil {
		return "", "processing-failed", "The display could not store the file."
	}
	_ = tr.file.Close()
	return sum, "", ""
}

// forward verifies the complete file, hands it to the Pi's media API and reports the result to the
// browser. It runs beside the receive loop, so pings are answered while a large file is read back.
func (p *peer) forward(ctx context.Context, tr *transfer) {
	defer tr.cancel()
	var phase atomic.Value
	phase.Store("verifying")
	p.sendCtrl(tr.xfer, map[string]any{"t": "status", "phase": "verifying"})
	stop := make(chan struct{})
	go func() { // reading back a large file and video conversion can take minutes on a Pi 3B+
		t := time.NewTicker(statusEvery)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				p.sendCtrl(tr.xfer, map[string]any{"t": "status", "phase": phase.Load()})
			}
		}
	}()
	var savedAs string
	sum, reason, message := verify(ctx, tr)
	if reason == "" {
		phase.Store("processing")
		p.sendCtrl(tr.xfer, map[string]any{"t": "status", "phase": "processing"})
		if tr.ingest {
			savedAs, reason, message = ingestToMediaAPI(ctx, p.s.cfg.apiURL, tr.path, tr.name)
		} else {
			savedAs, reason, message = uploadToMediaAPI(ctx, p.s.cfg.apiURL, tr.path, tr.name, tr.mime, tr.size)
		}
	}
	close(stop)
	if ctx.Err() != nil && reason != "" {
		reason, message = "cancelled", ""
	}
	if reason == "" && !p.savedFileExists(savedAs) {
		reason, message = "processing-failed", "The display did not find the saved file."
	}
	if reason != "" {
		p.fail(tr, reason, message)
		return
	}
	_ = os.Remove(tr.path)
	p.mu.Lock()
	if p.cur == tr {
		p.cur = nil
	}
	p.dead[tr.xfer] = true
	p.files++
	p.bytes += tr.size
	p.mu.Unlock()
	logf("session %s: file #%d saved as media (%d bytes in %s)", p.id, tr.xfer, tr.size, time.Since(tr.started).Round(time.Millisecond))
	p.sendCtrl(tr.xfer, map[string]any{"t": "result", "ok": true, "savedAs": savedAs, "sha256": sum, "size": tr.size})
	p.touch()
}

// savedFileExists confirms the media API really stored the file (when the media folder is readable).
func (p *peer) savedFileExists(name string) bool {
	dir := p.s.cfg.mediaDir
	if _, err := os.Stat(dir); err != nil {
		return true // cannot check here (different layout); the API's 201 stands
	}
	_, err := os.Stat(filepath.Join(dir, name))
	return err == nil
}

// close ends the connection once: deletes any unfinished temp file, closes Pion, reports.
func (p *peer) close(reason string, _ bool) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	for _, t := range p.timers {
		t.Stop()
	}
	if p.mediaCancel != nil {
		p.mediaCancel()
	}
	tr, hello, files, bytes, dc := p.cur, p.hello, p.files, p.bytes, p.dc
	finishing := tr != nil && tr.finishing
	var cancel context.CancelFunc
	if tr != nil {
		cancel = tr.cancel
	}
	p.cur = nil
	p.mu.Unlock()
	if tr != nil {
		if finishing && cancel != nil {
			cancel() // no browser left to confirm to: do not add the file
		}
		if !finishing {
			discard(tr)
		}
	}
	p.closeLanes()
	if dc != nil {
		_ = dc.Close()
	}
	_ = p.pc.Close()
	p.s.mu.Lock()
	delete(p.s.peers, p.o.SessionID)
	p.s.mu.Unlock()
	logf("session %s: closed (%s; %d file(s), %d bytes)", p.id, reason, files, bytes)
	if reason == "answer-refused" {
		return
	}
	if hello {
		go p.s.cloud.report(p.o.SessionID, "closed", "", files, bytes)
	} else {
		go p.s.cloud.report(p.o.SessionID, "failed", reason, 0, 0)
	}
}

func (s *service) closeAll(reason string) {
	s.mu.Lock()
	var ps []*peer
	for _, p := range s.peers {
		ps = append(ps, p)
	}
	s.mu.Unlock()
	for _, p := range ps {
		p.sendCtrl(0, map[string]any{"t": "bye", "reason": reason})
		p.close(reason, false)
	}
}

type pairInfo struct{ local, remote, proto string }

func (p pairInfo) String() string {
	if p.local == "" {
		return "candidate pair unknown"
	}
	return fmt.Sprintf("display %s ↔ browser %s over %s", p.local, p.remote, p.proto)
}

// selectedPair returns candidate TYPES only (never addresses) for the logs.
func selectedPair(pc *webrtc.PeerConnection) pairInfo {
	sctp := pc.SCTP()
	if sctp == nil || sctp.Transport() == nil || sctp.Transport().ICETransport() == nil {
		return pairInfo{}
	}
	pr, err := sctp.Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pr == nil || pr.Local == nil || pr.Remote == nil {
		return pairInfo{}
	}
	return pairInfo{local: pr.Local.Typ.String(), remote: pr.Remote.Typ.String(), proto: pr.Local.Protocol.String()}
}
