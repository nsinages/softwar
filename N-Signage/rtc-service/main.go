// Command n-signage-rtc is the REV5 WebRTC upload service of an N-Signage Raspberry Pi.
//
// It lets the owner's browser on ANY network send media straight to this Pi: the website relays
// only the SDP offer/answer (connection metadata), both peers discover their public address with
// STUN and open a DTLS-encrypted DataChannel by UDP hole punching (ICE). No TURN, no relay, no
// tunnel, no cloud storage. Received files are verified (size + SHA-256) and handed to the Pi's
// own media API, POST http://127.0.0.1:5000/api/upload, exactly like a same-Wi-Fi upload.
//
// Normative specification: docs/WEBRTC-REV4-CONTRACT.md (protocol "ns-upload/1").
//
//	idle      nothing is polled; the cloud agent's normal sync (every 60 s) reports this service and
//	          wakes it (POST 127.0.0.1:5081/wake) when the owner opens the Upload page or an offer waits
//	awake     long-poll /api/pi/sync?action=rtc-poll while armed or offers are pending
//	offer     validate → Pion answer (vanilla ICE) → rtc-answer → DataChannel "ns-upload-1"
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	version       = "1.0.8"
	protocolV     = 1
	serviceName   = "n-signage-rtc"
	channelLabel  = "ns-upload-1"
	maxPeers      = 2
	pollWaitS     = 8
	maxFileBytes  = 1<<53 - 1                 // no limit (largest exact JSON number): free space decides
	oldAPIMax     = 500*1024*1024 - 1024*1024 // a media API without /lan-ingest: 500 MiB incl. multipart overhead
	defaultWindow = 4 * 1024 * 1024
)

var (
	deviceIDRx  = regexp.MustCompile(`^[0-9a-f]{16}$`)
	sessionIDRx = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	nonceRx     = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
)

type config struct {
	cloudURL string // the website (https)
	home     string // N-Signage folder: data/ and media/
	apiURL   string // the Pi's own media API (loopback only)
	listen   string // local health / wake endpoint (loopback only)
	tmpDir   string
	mediaDir string
}

func env(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

func isLoopbackHost(h string) bool {
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func loadConfig() (config, error) {
	home := env("NSIGNAGE_HOME", "/home/ns/n-signage")
	c := config{
		cloudURL: strings.TrimRight(env("NSIGNAGE_CLOUD_URL", "https://software.nsinages.in"), "/"),
		home:     home,
		apiURL:   strings.TrimRight(env("NSIGNAGE_RTC_API", "http://127.0.0.1:5000"), "/"),
		listen:   env("NSIGNAGE_RTC_LISTEN", "127.0.0.1:5081"),
		tmpDir:   env("NSIGNAGE_RTC_TMP", filepath.Join(home, "data", "rtc-tmp")),
		mediaDir: env("NSIGNAGE_MEDIA", filepath.Join(home, "media")),
	}
	u, err := url.Parse(c.cloudURL)
	if err != nil || u.Host == "" || (u.Scheme != "https" && !(u.Scheme == "http" && os.Getenv("NSIGNAGE_RTC_ALLOW_HTTP_CLOUD") == "1")) {
		return c, fmt.Errorf("NSIGNAGE_CLOUD_URL must be an https URL")
	}
	a, err := url.Parse(c.apiURL)
	if err != nil || a.Scheme != "http" || !isLoopbackHost(a.Hostname()) || (a.Path != "" && a.Path != "/") {
		return c, fmt.Errorf("NSIGNAGE_RTC_API must be http://127.0.0.1:<port> (this Pi only)")
	}
	h, _, err := net.SplitHostPort(c.listen)
	if err != nil || !isLoopbackHost(h) {
		return c, fmt.Errorf("NSIGNAGE_RTC_LISTEN must be a loopback address")
	}
	return c, nil
}

// readIdentity reads the EXISTING device id and secret (never creates or changes them).
func readIdentity(home string) (id, secret string, err error) {
	raw, err := os.ReadFile(filepath.Join(home, "data", "device_identity.json"))
	if err != nil {
		return "", "", fmt.Errorf("device identity: %w", err)
	}
	var ident struct {
		DeviceID string `json:"device_id"`
	}
	if json.Unmarshal(raw, &ident) != nil || !deviceIDRx.MatchString(ident.DeviceID) {
		return "", "", errors.New("device_identity.json has no valid device_id")
	}
	s, err := os.ReadFile(filepath.Join(home, "data", "cloud_secret"))
	if err != nil {
		return "", "", fmt.Errorf("cloud secret: %w", err)
	}
	secret = strings.TrimSpace(string(s))
	if len(secret) < 32 {
		return "", "", errors.New("cloud_secret is missing or too short (the cloud agent creates it)")
	}
	return ident.DeviceID, secret, nil
}

func logf(format string, args ...any) { log.Printf(format, args...) }

// short is a session id prefix for logs (ids are not secret, but logs stay compact).
func short(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

// ---- the service -------------------------------------------------------------------

type service struct {
	cfg      config
	deviceID string
	cloud    *cloud
	freeFn   func(dir string) (uint64, error)

	mu       sync.Mutex
	peers    map[string]*peer
	seen     map[string]time.Time // answered / refused sessions (de-duplication, contract §4.3)
	polling  bool
	lastPoll time.Time
	lastErr  string
	authFailAt time.Time // the website refused the secret: report "unavailable" for a while

	wakeCh chan struct{}
}

func newService(cfg config, deviceID, secret string) *service {
	return &service{
		cfg: cfg, deviceID: deviceID, cloud: newCloud(cfg.cloudURL, deviceID, secret), freeFn: freeBytes,
		peers: map[string]*peer{}, seen: map[string]time.Time{}, wakeCh: make(chan struct{}, 1),
	}
}

func (s *service) wake() {
	select {
	case s.wakeCh <- struct{}{}:
	default:
	}
}

// run waits for wake-ups and long-polls while the website says the Pi is armed or offers wait.
func (s *service) run(ctx context.Context) {
	s.wake() // one check at start (an owner may already be on the Upload page)
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.wakeCh:
			s.pollWhileActive(ctx)
		}
	}
}

func (s *service) setPolling(v bool, errText string) {
	s.mu.Lock()
	s.polling = v
	if errText != "" || v {
		s.lastErr = errText
	}
	s.mu.Unlock()
}

func (s *service) pollWhileActive(ctx context.Context) {
	s.setPolling(true, "")
	defer s.setPolling(false, "")
	backoff, failures := time.Second, 0
	for ctx.Err() == nil {
		started := time.Now()
		block, err := s.cloud.poll(ctx, pollWaitS)
		if err != nil {
			var ae *apiError
			if errors.As(err, &ae) {
				switch {
				case ae.status == 401:
					s.mu.Lock()
					s.authFailAt = time.Now()
					s.mu.Unlock()
					logf("website refused the device secret (%s); waiting for the cloud agent to sync", ae.reason)
					s.setPolling(false, "auth-failed")
					return
				case ae.status == 409 || ae.status == 404 || ae.status == 400:
					// rtc-not-reported: the agent's next sync reports this service, then wakes it again
					logf("poll stopped: %s", ae.reason)
					s.setPolling(false, ae.reason)
					return
				case ae.status == 429:
					wait := ae.retryAfter
					if wait <= 0 {
						wait = 30 * time.Second
					}
					sleepCtx(ctx, wait)
					continue
				}
			}
			failures++
			s.setPolling(true, "website-unreachable")
			if failures >= 6 {
				logf("poll stopped after %d failures: %v", failures, err)
				return
			}
			sleepCtx(ctx, backoff)
			if backoff *= 2; backoff > 30*time.Second {
				backoff = 30 * time.Second
			}
			continue
		}
		backoff, failures = time.Second, 0
		s.mu.Lock()
		s.lastPoll, s.lastErr, s.authFailAt = time.Now(), "", time.Time{}
		s.mu.Unlock()
		for _, o := range block.Offers {
			go s.handleOffer(o)
		}
		if !block.Enabled || !(block.Armed || len(block.Offers) > 0 || block.Pending > 0) {
			return
		}
		if len(block.Offers) == 0 && time.Since(started) < time.Second {
			sleepCtx(ctx, time.Second) // never spin if the website answers at once
		}
	}
}

func sleepCtx(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

// claimSession de-duplicates offers by session id; true = this call owns the session.
func (s *service) claimSession(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, t := range s.seen {
		if time.Since(t) > 15*time.Minute {
			delete(s.seen, k)
		}
	}
	if _, dup := s.seen[id]; dup {
		return false
	}
	s.seen[id] = time.Now()
	return true
}

func (s *service) peerCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.peers)
}

// checkOffer applies contract §4.3; returns a refusal reason or "".
func checkOffer(o offer, now time.Time) string {
	switch {
	case o.Operation != "upload" || o.Protocol != protocolV:
		return "bad-offer"
	case !nonceRx.MatchString(o.ProofNonce):
		return "bad-offer"
	case o.ExpiresAt <= now.UnixMilli():
		return "expired"
	case validateSDP(o.OfferSDP, "offer") != nil:
		return "bad-offer"
	}
	return ""
}

func (s *service) handleOffer(o offer) {
	if !sessionIDRx.MatchString(o.SessionID) || !s.claimSession(o.SessionID) {
		return
	}
	id := short(o.SessionID)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if reason := checkOffer(o, time.Now()); reason != "" {
		logf("session %s: offer refused (%s)", id, reason)
		if reason != "expired" {
			_ = s.cloud.refuse(ctx, o.SessionID, reason)
		}
		return
	}
	if s.peerCount() >= maxPeers {
		logf("session %s: refused, %d connections already open", id, maxPeers)
		_ = s.cloud.refuse(ctx, o.SessionID, "busy")
		return
	}
	logf("session %s: offer received (browser candidates: %s)", id, candidateTypes(o.OfferSDP))
	p, answer, err := s.newPeer(o)
	if err != nil {
		logf("session %s: could not answer: %v", id, err)
		_ = s.cloud.refuse(ctx, o.SessionID, "internal")
		return
	}
	if err := s.cloud.answer(ctx, o.SessionID, answer); err != nil {
		logf("session %s: answer not accepted: %v", id, err)
		p.close("answer-refused", false)
		return
	}
	logf("session %s: answered (display candidates: %s)", id, candidateTypes(answer))
	p.answered()
}

// ---- local health + wake endpoint (127.0.0.1 only; used by the cloud agent) ----------

func (s *service) health() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := "ready"
	if !s.authFailAt.IsZero() && time.Since(s.authFailAt) < 5*time.Minute {
		state = "unavailable"
	}
	h := map[string]any{
		"ok": true, "service": serviceName, "version": version, "protocol": protocolV, "state": state,
		"deviceId": s.deviceID, "peers": len(s.peers), "polling": s.polling,
	}
	if !s.lastPoll.IsZero() {
		h["lastPollAt"] = s.lastPoll.UnixMilli()
	}
	if s.lastErr != "" {
		h["lastError"] = s.lastErr
	}
	return h
}

func (s *service) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(s.health())
	})
	// The agent wakes the service when its sync says the Pi is armed or offers wait. The custom
	// header keeps web pages (e.g. the kiosk browser) from triggering it with a simple form post.
	mux.HandleFunc("/wake", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("X-NS-Agent") != "1" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		s.wake()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	return mux
}

// cleanTmp deletes leftovers of interrupted transfers (contract §9.7) and makes the folder private.
func cleanTmp(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(dir, 0o700)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "rtc-") {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
	return nil
}

func main() {
	log.SetFlags(0) // journald adds timestamps
	if len(os.Args) > 1 && (os.Args[1] == "version" || os.Args[1] == "--version") {
		fmt.Println(version)
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "nat-check" {
		runNatCheck()
	}
	cfg, err := loadConfig()
	if err != nil {
		log.Fatalf("config: %v", err)
	}
	id, secret, err := readIdentity(cfg.home)
	if err != nil {
		log.Fatalf("%v", err)
	}
	if err := cleanTmp(cfg.tmpDir); err != nil {
		log.Fatalf("temp folder %s: %v", cfg.tmpDir, err)
	}
	s := newService(cfg, id, secret)
	ln, err := net.Listen("tcp", cfg.listen)
	if err != nil {
		log.Fatalf("local endpoint %s: %v", cfg.listen, err)
	}
	srv := &http.Server{Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	logf("%s %s (protocol ns-upload/%d) for device %s; website %s; media API %s; local endpoint %s",
		serviceName, version, protocolV, id, cfg.cloudURL, cfg.apiURL, cfg.listen)
	s.run(ctx)
	s.closeAll("shutdown")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}
