package main

// End-to-end tests of the REV5 service with REAL WebRTC (Pion on both ends, real ICE/DTLS/SCTP on
// this machine's interfaces), a fake website (signaling only) and a fake Pi media API. The "browser"
// below speaks ns-upload/1 exactly like shared/rtcTransport.js.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// ---- fake website ----------------------------------------------------------------

type fakeSite struct {
	t       *testing.T
	srv     *httptest.Server
	secret  string
	mu      sync.Mutex
	queue   []offer
	answers map[string]chan string
	refused map[string]string
	reports []map[string]any
	polls   int
}

func newFakeSite(t *testing.T, secret string) *fakeSite {
	f := &fakeSite{t: t, secret: secret, answers: map[string]chan string{}, refused: map[string]string{}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeSite) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Header.Get("Authorization") != "Bearer "+f.secret {
		w.WriteHeader(401)
		_, _ = w.Write([]byte(`{"ok":false,"error":"Device authentication failed","reason":"bad-device-secret"}`))
		return
	}
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	f.mu.Lock()
	defer f.mu.Unlock()
	switch r.URL.Query().Get("action") {
	case "rtc-poll":
		f.polls++
		offers := f.queue
		f.queue = nil
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "rtc": map[string]any{"enabled": true, "armed": false, "offers": offers, "pending": 0}})
	case "rtc-answer":
		id, _ := body["sessionId"].(string)
		if e, ok := body["error"].(map[string]any); ok {
			f.refused[id], _ = e["reason"].(string)
			_, _ = w.Write([]byte(`{"ok":true,"state":"failed"}`))
			return
		}
		sdp, _ := body["sdp"].(string)
		if err := validateSDP(sdp, "answer"); err != nil {
			w.WriteHeader(400)
			fmt.Fprintf(w, `{"ok":false,"reason":"bad-sdp","error":%q}`, err.Error())
			return
		}
		if ch := f.answers[id]; ch != nil {
			ch <- sdp
		}
		_, _ = w.Write([]byte(`{"ok":true,"state":"answered"}`))
	case "rtc-report":
		f.reports = append(f.reports, body)
		_, _ = w.Write([]byte(`{"ok":true,"state":"x"}`))
	default:
		w.WriteHeader(404)
	}
}

func (f *fakeSite) offer(o offer) chan string {
	f.mu.Lock()
	defer f.mu.Unlock()
	ch := make(chan string, 2)
	f.answers[o.SessionID] = ch
	f.queue = append(f.queue, o)
	return ch
}

func (f *fakeSite) waitReport(t *testing.T, session, state string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		f.mu.Lock()
		for _, r := range f.reports {
			if r["sessionId"] == session && r["state"] == state {
				f.mu.Unlock()
				return r
			}
		}
		f.mu.Unlock()
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("no %q report for the session", state)
	return nil
}

// ---- fake Pi media API (/api/upload) ------------------------------------------------

type fakeAPI struct {
	srv     *httptest.Server
	mu      sync.Mutex
	saved   map[string][]byte
	mode    string // "" (REV4 {saved}) | "filename" | "fail" | "slow"
	calls   int
	media   string
	delay   time.Duration
	lengths []int64
	thumbs  map[string][]byte // GET /lan-thumb/<name> (Media-page previews)
	thumbN  int
	files   map[string][]byte // GET /media/<name>
	frozen  string            // /lan-freeze state
	lastFreeze map[string]any
	noDelete   bool
	ingestDir string // set: the media API has /lan-ingest // display software without /lan-delete
}

func newFakeAPI(t *testing.T, media string) *fakeAPI {
	a := &fakeAPI{saved: map[string][]byte{}, media: media, thumbs: map[string][]byte{}, files: map[string][]byte{}}
	a.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if name, ok := strings.CutPrefix(r.URL.Path, "/lan-thumb/"); ok && r.Method == http.MethodGet {
			a.mu.Lock()
			a.thumbN++
			jpg, found := a.thumbs[name]
			a.mu.Unlock()
			if !found {
				w.WriteHeader(404)
				return
			}
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = w.Write(jpg)
			return
		}
		if name, ok := strings.CutPrefix(r.URL.Path, "/media/"); ok && r.Method == http.MethodGet {
			a.mu.Lock()
			data, found := a.files[name]
			a.mu.Unlock()
			if !found {
				w.WriteHeader(404)
				return
			}
			ct := "image/jpeg"
			if strings.HasSuffix(name, ".mp4") {
				ct = "video/mp4"
			}
			w.Header().Set("Content-Type", ct)
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			_, _ = w.Write(data)
			return
		}
		if r.URL.Path == "/lan-ingest" {
			a.mu.Lock()
			defer a.mu.Unlock()
			if a.ingestDir == "" { // older app.py
				w.WriteHeader(404)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if r.Method == http.MethodGet {
				_, _ = w.Write([]byte(`{"ingest":true}`))
				return
			}
			var body struct{ Part, Name string }
			_ = json.NewDecoder(r.Body).Decode(&body)
			data, err := os.ReadFile(filepath.Join(a.ingestDir, body.Part))
			if err == nil {
				err = os.Rename(filepath.Join(a.ingestDir, body.Part), filepath.Join(media, body.Name))
			}
			if err != nil {
				w.WriteHeader(400)
				return
			}
			a.saved[body.Name] = data
			w.WriteHeader(201)
			fmt.Fprintf(w, `{"saved":%q,"converted":false}`, body.Name)
			return
		}
		if r.URL.Path == "/lan-delete" && r.Method == http.MethodPost {
			a.mu.Lock()
			defer a.mu.Unlock()
			var body struct {
				DeviceID string   `json:"deviceId"`
				Files    []string `json:"files"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if a.noDelete {
				w.WriteHeader(404)
				return
			}
			if body.DeviceID != testDevice {
				w.WriteHeader(409)
				return
			}
			for _, f := range body.Files {
				delete(a.files, f)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "deviceId": testDevice, "deleted": body.Files, "failed": []any{}})
			return
		}
		if r.URL.Path == "/lan-freeze" {
			a.mu.Lock()
			defer a.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			if r.Method == http.MethodPost {
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				a.lastFreeze = body
				if body["deviceId"] != testDevice {
					w.WriteHeader(409)
					_, _ = w.Write([]byte(`{"error":"different display"}`))
					return
				}
				f, _ := body["file"].(string)
				if f != "" && a.files[f] == nil {
					w.WriteHeader(404)
					fmt.Fprintf(w, `{"error":"\"%s\" is no longer on the display.","deviceId":%q}`, f, testDevice)
					return
				}
				a.frozen = f
			}
			if a.frozen == "" {
				fmt.Fprintf(w, `{"deviceId":%q,"file":null}`, testDevice)
			} else {
				fmt.Fprintf(w, `{"deviceId":%q,"file":%q}`, testDevice, a.frozen)
			}
			return
		}
		a.mu.Lock()
		a.calls++
		a.lengths = append(a.lengths, r.ContentLength)
		mode, delay := a.mode, a.delay
		a.mu.Unlock()
		if r.Method != http.MethodPost || r.URL.Path != "/api/upload" || len(r.TransferEncoding) > 0 {
			w.WriteHeader(400)
			return
		}
		file, hdr, err := r.FormFile("file")
		if err != nil {
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":"no file"}`))
			return
		}
		data, _ := io.ReadAll(file)
		time.Sleep(delay)
		if mode == "fail" {
			w.WriteHeader(500)
			_, _ = w.Write([]byte(`{"error":"media upload failed; existing media was preserved"}`))
			return
		}
		name := strings.ReplaceAll(hdr.Filename, " ", "_")
		a.mu.Lock()
		a.saved[name] = data
		a.mu.Unlock()
		_ = os.WriteFile(filepath.Join(media, name), data, 0o644)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(201)
		if mode == "filename" {
			fmt.Fprintf(w, `{"success":true,"filename":%q}`, name)
		} else {
			fmt.Fprintf(w, `{"saved":%q,"converted":false}`, name)
		}
	}))
	t.Cleanup(a.srv.Close)
	return a
}

// ---- the Pi under test ---------------------------------------------------------------

type pi struct {
	s      *service
	site   *fakeSite
	api    *fakeAPI
	home   string
	cancel context.CancelFunc
}

const testDevice = "0123456789abcdef"

func startPi(t *testing.T) *pi {
	t.Helper()
	home := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(home, "data"), 0o700))
	must(t, os.MkdirAll(filepath.Join(home, "media"), 0o755))
	secret := strings.Repeat("s", 48)
	must(t, os.WriteFile(filepath.Join(home, "data", "device_identity.json"), []byte(`{"device_id":"`+testDevice+`"}`), 0o600))
	must(t, os.WriteFile(filepath.Join(home, "data", "cloud_secret"), []byte(secret+"\n"), 0o600))
	site := newFakeSite(t, secret)
	api := newFakeAPI(t, filepath.Join(home, "media"))
	cfg := config{cloudURL: site.srv.URL, home: home, apiURL: api.srv.URL, listen: "127.0.0.1:0",
		tmpDir: filepath.Join(home, "data", "rtc-tmp"), mediaDir: filepath.Join(home, "media")}
	must(t, cleanTmp(cfg.tmpDir))
	id, sec, err := readIdentity(home)
	must(t, err)
	s := newService(cfg, id, sec)
	s.freeFn = func(string) (uint64, error) { return 8 << 30, nil }
	ctx, cancel := context.WithCancel(context.Background())
	go s.run(ctx)
	p := &pi{s: s, site: site, api: api, home: home, cancel: cancel}
	t.Cleanup(func() { cancel(); s.closeAll("test-end") })
	return p
}

func (p *pi) tmpFiles(t *testing.T) []string {
	t.Helper()
	e, err := os.ReadDir(p.s.cfg.tmpDir)
	must(t, err)
	var names []string
	for _, x := range e {
		names = append(names, x.Name())
	}
	return names
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// ---- the "browser" ---------------------------------------------------------------------

type browser struct {
	t       *testing.T
	pc      *webrtc.PeerConnection
	dc      *webrtc.DataChannel
	frames  chan frame
	opened  chan struct{}
	closed  chan struct{}
	session string
	nonce   string
}

func uuid4() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func nonce() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func newBrowser(t *testing.T) *browser {
	t.Helper()
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	must(t, err)
	t.Cleanup(func() { _ = pc.Close() })
	ordered := true
	dc, err := pc.CreateDataChannel(channelLabel, &webrtc.DataChannelInit{Ordered: &ordered})
	must(t, err)
	b := &browser{t: t, pc: pc, dc: dc, frames: make(chan frame, 4096), opened: make(chan struct{}), closed: make(chan struct{}), session: uuid4(), nonce: nonce()}
	dc.OnOpen(func() { close(b.opened) })
	dc.OnClose(func() { close(b.closed) })
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		f, perr := decodeFrame(append([]byte(nil), m.Data...), maxFrame)
		if perr != nil {
			t.Errorf("Pi sent a bad frame: %v", perr)
			return
		}
		if f.typ == tData {
			t.Errorf("Pi must never send DATA")
		}
		b.frames <- f
	})
	offerDesc, err := pc.CreateOffer(nil)
	must(t, err)
	gathered := webrtc.GatheringCompletePromise(pc)
	must(t, pc.SetLocalDescription(offerDesc))
	<-gathered
	return b
}

func (b *browser) offer() offer {
	now := time.Now()
	return offer{SessionID: b.session, Operation: "upload", Protocol: 1, OfferSDP: b.pc.LocalDescription().SDP,
		ProofNonce: b.nonce, ExpiresAt: now.Add(90 * time.Second).UnixMilli(), ValidUntil: now.Add(30 * time.Minute).UnixMilli(),
		Limits: offerLimits{MaxFileBytes: maxFileBytes, MaxFiles: 100, Extensions: builtinExtensions}}
}

// connect: offer through the fake website, wake the Pi, apply its answer, wait for the channel.
func (b *browser) connect(p *pi) {
	b.t.Helper()
	ch := p.site.offer(b.offer())
	p.s.wake()
	select {
	case sdp := <-ch:
		must(b.t, b.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}))
	case <-time.After(15 * time.Second):
		b.t.Fatal("the Pi did not answer")
	}
	select {
	case <-b.opened:
	case <-time.After(20 * time.Second):
		b.t.Fatal("DataChannel did not open")
	}
}

func (b *browser) ctrl(xfer uint32, msg map[string]any) {
	b.t.Helper()
	f, err := encodeCtrl(xfer, msg)
	must(b.t, err)
	must(b.t, b.dc.Send(f))
}

func (b *browser) data(xfer, seq uint32, p []byte, end bool) {
	b.t.Helper()
	must(b.t, b.dc.Send(encodeData(xfer, seq, p, end)))
}

// next returns the next CTRL message whose "t" is not in skip.
func (b *browser) next(skip ...string) frame {
	b.t.Helper()
	for {
		select {
		case f := <-b.frames:
			if !contains(skip, f.t()) {
				return f
			}
		case <-time.After(20 * time.Second):
			b.t.Fatal("no message from the Pi within 20 s")
		}
	}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (b *browser) hello() frame {
	b.t.Helper()
	b.ctrl(0, map[string]any{"t": "hello", "proto": 1, "sessionId": b.session, "client": "go-test", "maxFrame": maxFrame})
	h := b.next()
	if h.t() != "hello" {
		b.t.Fatalf("expected hello, got %v", h.msg)
	}
	return h
}

// sendFile runs one transfer like rtcTransport.sendFile, honouring the Pi's window; returns the result.
func (b *browser) sendFile(xfer uint32, name string, content []byte, mutate func(seq uint32, p []byte) (uint32, []byte)) frame {
	b.t.Helper()
	sum := sha256.Sum256(content)
	b.ctrl(xfer, map[string]any{"t": "file-start", "name": name, "size": len(content), "mime": "image/jpeg", "sha256": hex.EncodeToString(sum[:])})
	acc := b.next()
	if acc.t() != "file-accept" {
		return acc
	}
	window, _ := integer(acc.msg, "window")
	per := maxFrame - dataOverhead
	var sent, acked int64
	seq := uint32(0)
	for off := 0; off < len(content); off += per {
		piece := content[off:min(len(content), off+per)]
		for sent-acked+int64(len(piece)) > window {
			f := b.next()
			if f.t() == "result" {
				return f
			}
			if f.t() == "ack" {
				acked, _ = integer(f.msg, "received")
			}
		}
		s, p := seq, piece
		if mutate != nil {
			s, p = mutate(seq, piece)
		}
		b.data(xfer, s, p, off+len(piece) == len(content))
		seq++
		sent += int64(len(piece))
	}
	return b.next("ack", "status")
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

// ---- tests -------------------------------------------------------------------------------

func TestGoldenVectors(t *testing.T) {
	ping, err := encodeCtrl(0, struct {
		T string `json:"t"`
		N int    `json:"n"`
	}{"ping", 1})
	must(t, err)
	if got := hex.EncodeToString(ping); got != "01000000000"+"07b2274223a2270696e67222c226e223a317d" {
		t.Fatalf("CTRL golden vector: %s", got)
	}
	d := encodeData(258, 7, []byte("ab"), true)
	if got := hex.EncodeToString(d); got != "0201000001020000000"+"76162" {
		t.Fatalf("DATA golden vector: %s", got)
	}
	f, perr := decodeFrame(d, maxFrame)
	if perr != nil || f.xfer != 258 || f.seq != 7 || !f.end || string(f.data) != "ab" {
		t.Fatalf("decode DATA: %+v %v", f, perr)
	}
	for name, raw := range map[string][]byte{
		"short":        {1, 0, 0},
		"unknown type": encodeFrame(9, 0, 0, []byte(`{"t":"x"}`)),
		"ctrl flags":   encodeFrame(tCtrl, 1, 0, []byte(`{"t":"x"}`)),
		"no t":         encodeFrame(tCtrl, 0, 0, []byte(`{"x":1}`)),
		"not json":     encodeFrame(tCtrl, 0, 0, []byte(`{{`)),
		"data xfer 0":  encodeFrame(tData, 0, 0, []byte{0, 0, 0, 0, 1}),
		"empty data":   encodeFrame(tData, 0, 1, []byte{0, 0, 0, 0}),
		"data flags":   encodeFrame(tData, 2, 1, []byte{0, 0, 0, 0, 1}),
		"too big":      make([]byte, maxFrame+1),
	} {
		if _, perr := decodeFrame(raw, maxFrame); perr == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

const chromeOffer = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\na=extmap-allow-mixed\r\na=msid-semantic: WMS\r\n" +
	"m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\n" +
	"a=candidate:3829318237 1 udp 2113937151 2c1a1b5e-5d3c-4e57-9d39-0b1b3c1e2f10.local 54321 typ host generation 0 network-cost 999\r\n" +
	"a=candidate:842163049 1 udp 1677729535 203.0.113.7 54321 typ srflx raddr 0.0.0.0 rport 0 generation 0 network-cost 999\r\n" +
	"a=ice-ufrag:Ab3d\r\na=ice-pwd:abcdefghijklmnopqrstuvwx\r\na=ice-options:trickle\r\n" +
	"a=fingerprint:sha-256 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89\r\n" +
	"a=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\na=max-message-size:262144\r\n"

func TestSDPRules(t *testing.T) {
	if err := validateSDP(chromeOffer, "offer"); err != nil {
		t.Fatalf("Chrome-style offer refused: %v", err)
	}
	if validateSDP(chromeOffer, "answer") == nil {
		t.Fatal("actpass accepted in an answer")
	}
	relay := strings.Replace(chromeOffer, "typ srflx", "typ relay", 1)
	if validateSDP(relay, "offer") == nil {
		t.Fatal("relay candidate accepted")
	}
	audio := strings.Replace(chromeOffer, "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "m=audio 9 UDP/TLS/RTP/SAVPF 111", 1)
	if validateSDP(audio, "offer") == nil {
		t.Fatal("audio accepted")
	}
	noUDP := strings.NewReplacer("a=candidate:3829318237", "x=", "a=candidate:842163049", "x=").Replace(chromeOffer)
	if validateSDP(noUDP, "offer") == nil {
		t.Fatal("SDP without candidates accepted")
	}
	zone := "v=0\r\na=candidate:1 1 udp 1 fe80::1%wlan0 5000 typ host\r\na=candidate:2 1 tcp 1 10.0.0.2 9 typ host tcptype active\r\na=candidate:3 1 udp 1 10.0.0.2 5000 typ host\r\n"
	if got := sanitizeAnswer(zone); strings.Contains(got, "fe80") || strings.Contains(got, "tcp") || !strings.Contains(got, "10.0.0.2 5000") {
		t.Fatalf("sanitizeAnswer: %q", got)
	}
}

func TestUploadEndToEnd(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	h := b.hello()
	if h.msg["deviceId"] != testDevice || h.msg["sessionId"] != b.session || h.msg["proof"] != b.nonce || h.msg["service"] != serviceName {
		t.Fatalf("Pi hello: %v", h.msg)
	}
	p.site.waitReport(t, b.session, "connected")

	for i, size := range []int{1, 65526, 3*1024*1024 + 12345} {
		content := randomBytes(size)
		name := fmt.Sprintf("photo %d.jpg", i)
		r := b.sendFile(uint32(i+1), name, content, nil)
		sum := sha256.Sum256(content)
		if r.t() != "result" || r.msg["ok"] != true || r.msg["sha256"] != hex.EncodeToString(sum[:]) {
			t.Fatalf("file %d result: %v", i, r.msg)
		}
		if n, _ := integer(r.msg, "size"); n != int64(size) {
			t.Fatalf("size %d != %d", n, size)
		}
		saved := r.msg["savedAs"].(string)
		if !bytes.Equal(p.api.saved[saved], content) {
			t.Fatalf("media API got different bytes for %s", saved)
		}
	}
	if left := p.tmpFiles(t); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
	for _, l := range p.api.lengths {
		if l <= 0 {
			t.Fatal("upload to the media API had no exact Content-Length")
		}
	}
	b.ctrl(0, map[string]any{"t": "ping", "n": 7})
	if pong := b.next(); pong.t() != "pong" {
		t.Fatalf("expected pong, got %v", pong.msg)
	}
	b.ctrl(0, map[string]any{"t": "bye", "reason": "done"})
	r := p.site.waitReport(t, b.session, "closed")
	if r["filesSaved"] != float64(3) {
		t.Fatalf("closed report: %v", r)
	}
}

// The media API of the "unlimited" update takes the finished file over by name.
func TestIngestMovesTheFile(t *testing.T) {
	p := startPi(t)
	p.api.ingestDir = p.s.cfg.tmpDir
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	content := randomBytes(2*1024*1024 + 77)
	r := b.sendFile(1, "clip.mp4", content, nil)
	if r.msg["ok"] != true || r.msg["savedAs"] != "clip.mp4" || !bytes.Equal(p.api.saved["clip.mp4"], content) {
		t.Fatalf("result: %v", r.msg)
	}
	if p.api.calls != 0 || len(p.tmpFiles(t)) != 0 {
		t.Fatal("the file was also uploaded, or left behind")
	}
}

// No size limit but the free space; an older media API keeps its 500 MB limit.
func TestLargeFilesNeedOnlyFreeSpace(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	if n, _ := integer(b.hello().msg, "maxFileBytes"); n != maxFileBytes {
		t.Fatalf("maxFileBytes %d", n)
	}
	const gib = int64(1) << 30
	start := func(xfer uint32, size int64) frame {
		b.ctrl(xfer, map[string]any{"t": "file-start", "name": "big.mp4", "size": size, "mime": "video/mp4", "sha256": strings.Repeat("a", 64)})
		return b.next()
	}
	if r := start(1, 3*gib); r.msg["reason"] != "too-large" {
		t.Fatalf("older media API: %v", r.msg)
	}
	p.api.mu.Lock()
	p.api.ingestDir = p.s.cfg.tmpDir
	p.api.mu.Unlock()
	if r := start(2, 9*gib); r.msg["reason"] != "insufficient-storage" { // 8 GiB free
		t.Fatalf("no space: %v", r.msg)
	}
	if r := start(3, 7*gib); r.t() != "file-accept" { // one copy only
		t.Fatalf("7 GiB with 8 GiB free: %v", r.msg)
	}
}

func TestLifetimeDoesNotCutATransfer(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	content := randomBytes(100000)
	sum := sha256.Sum256(content)
	b.ctrl(1, map[string]any{"t": "file-start", "name": "a.jpg", "size": len(content), "mime": "image/jpeg", "sha256": hex.EncodeToString(sum[:])})
	b.next()
	b.data(1, 0, content[:50000], false)
	p.s.mu.Lock()
	peer := p.s.peers[b.session]
	p.s.mu.Unlock()
	time.Sleep(200 * time.Millisecond)
	peer.closeWhenDone("session-expired")
	b.data(1, 1, content[50000:], true)
	if r := b.next("ack", "status"); r.t() != "result" || r.msg["ok"] != true {
		t.Fatalf("the transfer was cut at the end of the session: %v", r.msg)
	}
	if r := b.next(); r.t() != "bye" {
		t.Fatalf("expected bye after the file, got %v", r.msg)
	}
}

func TestRepoAPIReplyShape(t *testing.T) {
	p := startPi(t)
	p.api.mode = "filename"
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	if r := b.sendFile(1, "a.png", randomBytes(1000), nil); r.msg["ok"] != true || r.msg["savedAs"] != "a.png" {
		t.Fatalf("result: %v", r.msg)
	}
}

func TestWrongSessionInHello(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	b.ctrl(0, map[string]any{"t": "hello", "proto": 1, "sessionId": uuid4()})
	if e := b.next(); e.t() != "error" || e.msg["reason"] != "session-mismatch" || e.msg["fatal"] != true {
		t.Fatalf("expected fatal session-mismatch, got %v", e.msg)
	}
	select {
	case <-b.closed:
	case <-time.After(10 * time.Second):
		t.Fatal("channel not closed")
	}
	if r := p.site.waitReport(t, b.session, "failed"); r["reason"] != "session-mismatch" {
		t.Fatalf("report: %v", r)
	}
}

func TestHelloRequiredFirst(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	b.ctrl(1, map[string]any{"t": "file-start", "name": "a.jpg"})
	if e := b.next(); e.msg["reason"] != "hello-required" {
		t.Fatalf("expected hello-required, got %v", e.msg)
	}
}

func TestBadSequenceAndChecksum(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	content := randomBytes(300_000)
	r := b.sendFile(1, "x.jpg", content, func(seq uint32, piece []byte) (uint32, []byte) {
		if seq == 2 {
			return 3, piece
		}
		return seq, piece
	})
	if r.msg["ok"] != false || r.msg["reason"] != "bad-sequence" {
		t.Fatalf("expected bad-sequence, got %v", r.msg)
	}
	// connection survives; a corrupted byte is caught by the SHA-256
	r = b.sendFile(2, "y.jpg", content, func(seq uint32, piece []byte) (uint32, []byte) {
		if seq == 1 {
			c := append([]byte(nil), piece...)
			c[10] ^= 0xff
			return seq, c
		}
		return seq, piece
	})
	if r.msg["ok"] != false || r.msg["reason"] != "checksum-mismatch" {
		t.Fatalf("expected checksum-mismatch, got %v", r.msg)
	}
	time.Sleep(200 * time.Millisecond)
	if p.api.calls != 0 || len(p.tmpFiles(t)) != 0 {
		t.Fatalf("damaged file reached the media API (%d calls) or temp left %v", p.api.calls, p.tmpFiles(t))
	}
	if ok := b.sendFile(3, "z.jpg", content, nil); ok.msg["ok"] != true {
		t.Fatalf("clean retry failed: %v", ok.msg)
	}
}

func TestCancelMidTransfer(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	content := randomBytes(2 * 1024 * 1024)
	sum := sha256.Sum256(content)
	b.ctrl(1, map[string]any{"t": "file-start", "name": "v.mp4", "size": len(content), "mime": "video/mp4", "sha256": hex.EncodeToString(sum[:])})
	if a := b.next(); a.t() != "file-accept" {
		t.Fatalf("expected file-accept: %v", a.msg)
	}
	for seq := 0; seq < 5; seq++ {
		b.data(1, uint32(seq), content[seq*60000:(seq+1)*60000], false)
	}
	b.ctrl(1, map[string]any{"t": "cancel", "reason": "cancelled"})
	if r := b.next("ack"); r.msg["reason"] != "cancelled" || r.msg["ok"] != false {
		t.Fatalf("expected cancelled result, got %v", r.msg)
	}
	time.Sleep(100 * time.Millisecond)
	if len(p.tmpFiles(t)) != 0 || p.api.calls != 0 {
		t.Fatal("cancelled file left behind or forwarded")
	}
}

func TestRejections(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	sum := strings.Repeat("a", 64)
	cases := []struct {
		msg    map[string]any
		reason string
	}{
		{map[string]any{"name": "../etc/passwd.jpg", "size": 10, "sha256": sum}, "invalid-name"},
		{map[string]any{"name": ".hidden.jpg", "size": 10, "sha256": sum}, "invalid-name"},
		{map[string]any{"name": "a\x01.jpg", "size": 10, "sha256": sum}, "invalid-name"},
		{map[string]any{"name": "run.sh", "size": 10, "sha256": sum}, "unsupported-type"},
		{map[string]any{"name": "big.mp4", "size": maxFileBytes + 1, "sha256": sum}, "too-large"},
		{map[string]any{"name": "zero.mp4", "size": 0, "sha256": sum}, "too-large"},
		{map[string]any{"name": "f.mp4", "size": 10.5, "sha256": sum}, "too-large"},
		{map[string]any{"name": "s.mp4", "size": 10, "sha256": "XYZ"}, "protocol"},
	}
	for i, c := range cases {
		c.msg["t"] = "file-start"
		c.msg["mime"] = "video/mp4"
		b.ctrl(uint32(i+1), c.msg)
		if r := b.next(); r.t() != "file-reject" || r.msg["reason"] != c.reason {
			t.Errorf("%v: expected %s, got %v", c.msg["name"], c.reason, r.msg)
		}
	}
	p.s.freeFn = func(string) (uint64, error) { return 100 * 1024 * 1024, nil }
	b.ctrl(50, map[string]any{"t": "file-start", "name": "big.mp4", "size": 40 * 1024 * 1024, "mime": "video/mp4", "sha256": sum})
	if r := b.next(); r.msg["reason"] != "insufficient-storage" {
		t.Fatalf("expected insufficient-storage, got %v", r.msg)
	}
}

func TestMediaAPIFailures(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	p.api.mode = "fail"
	r := b.sendFile(1, "a.jpg", randomBytes(5000), nil)
	if r.msg["reason"] != "processing-failed" || !strings.Contains(fmt.Sprint(r.msg["message"]), "existing media was preserved") {
		t.Fatalf("expected processing-failed with the API's text, got %v", r.msg)
	}
	// media API down: nothing listens on its port
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	p.s.cfg.apiURL = "http://" + addr
	r = b.sendFile(2, "b.jpg", randomBytes(5000), nil)
	if r.msg["reason"] != "pi-api-unreachable" {
		t.Fatalf("expected pi-api-unreachable, got %v", r.msg)
	}
	if left := p.tmpFiles(t); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
}

func TestLongProcessingSendsStatus(t *testing.T) {
	old := statusEvery
	statusEvery = 300 * time.Millisecond
	defer func() { statusEvery = old }()
	p := startPi(t)
	p.api.delay = 1500 * time.Millisecond // like a video conversion
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	content := randomBytes(4000)
	sum := sha256.Sum256(content)
	b.ctrl(1, map[string]any{"t": "file-start", "name": "v.webm", "size": len(content), "mime": "video/webm", "sha256": hex.EncodeToString(sum[:])})
	b.next()
	b.data(1, 0, content, true)
	statuses := 0
	for {
		f := b.next("ack")
		if f.t() == "status" {
			statuses++
			continue
		}
		if f.t() != "result" || f.msg["ok"] != true {
			t.Fatalf("result: %v", f.msg)
		}
		break
	}
	if statuses < 4 { // verifying + processing + ≥2 keep-alives
		t.Fatalf("only %d status messages during a long processing step", statuses)
	}
}

func TestOfferChecksBusyAndDuplicates(t *testing.T) {
	p := startPi(t)
	b1, b2 := newBrowser(t), newBrowser(t)
	b1.connect(p)
	b2.connect(p)
	// a third connection is refused (at most 2 peers)
	b3 := newBrowser(t)
	p.site.offer(b3.offer())
	p.s.wake()
	waitFor(t, func() bool { p.site.mu.Lock(); defer p.site.mu.Unlock(); return p.site.refused[b3.session] == "busy" })
	// a re-delivered offer (same session id) is never answered twice
	p.site.offer(b1.offer())
	p.s.wake()
	time.Sleep(500 * time.Millisecond)
	select {
	case <-p.site.answers[b1.session]:
		t.Fatal("duplicate offer answered twice")
	default:
	}
	// a malformed offer is refused, not answered
	b4 := newBrowser(t)
	bad := b4.offer()
	bad.ProofNonce = "short"
	p.site.offer(bad)
	p.s.wake()
	waitFor(t, func() bool { p.site.mu.Lock(); defer p.site.mu.Unlock(); return p.site.refused[b4.session] != "" })
}

func TestLocalEndpoint(t *testing.T) {
	p := startPi(t)
	srv := httptest.NewServer(p.s.handler())
	defer srv.Close()
	res, err := http.Get(srv.URL + "/health")
	must(t, err)
	var h map[string]any
	_ = json.NewDecoder(res.Body).Decode(&h)
	res.Body.Close()
	if h["ok"] != true || h["state"] != "ready" || h["deviceId"] != testDevice || h["protocol"] != float64(1) {
		t.Fatalf("health: %v", h)
	}
	res, _ = http.Post(srv.URL+"/wake", "text/plain", nil)
	if res.StatusCode != 403 {
		t.Fatalf("wake without the agent header: %d", res.StatusCode)
	}
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/wake", nil)
	req.Header.Set("X-NS-Agent", "1")
	res, err = http.DefaultClient.Do(req)
	must(t, err)
	if res.StatusCode != 200 {
		t.Fatalf("wake: %d", res.StatusCode)
	}
}

func TestConfigRefusesNonLoopback(t *testing.T) {
	t.Setenv("NSIGNAGE_RTC_API", "http://192.168.1.5:5000")
	if _, err := loadConfig(); err == nil {
		t.Fatal("non-loopback media API accepted")
	}
	t.Setenv("NSIGNAGE_RTC_API", "")
	t.Setenv("NSIGNAGE_CLOUD_URL", "http://example.com")
	if _, err := loadConfig(); err == nil {
		t.Fatal("plain-http website accepted")
	}
	t.Setenv("NSIGNAGE_CLOUD_URL", "")
	t.Setenv("NSIGNAGE_RTC_LISTEN", "0.0.0.0:5081")
	if _, err := loadConfig(); err == nil {
		t.Fatal("public listen address accepted")
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("condition not reached")
}

var _ = binary.BigEndian
var _ = multipart.ErrMessageTooLarge
