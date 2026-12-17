package main

// Website signaling client (contract §4): rtc-poll, rtc-answer, rtc-report on /api/pi/sync,
// authenticated with the Pi's EXISTING device secret. Only connection metadata travels here.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"
)

type iceServer struct {
	URLs json.RawMessage `json:"urls"` // a string or a list of strings
}

func (s iceServer) urls() []string {
	var one string
	if json.Unmarshal(s.URLs, &one) == nil {
		return []string{one}
	}
	var many []string
	_ = json.Unmarshal(s.URLs, &many)
	return many
}

type offerLimits struct {
	MaxFileBytes int64    `json:"maxFileBytes"`
	MaxFiles     int      `json:"maxFiles"`
	Extensions   []string `json:"extensions"`
}

// offer is one connection request from the owner's browser (contract §4.3).
type offer struct {
	SessionID  string      `json:"sessionId"`
	Operation  string      `json:"operation"`
	Protocol   int         `json:"protocol"`
	OfferSDP   string      `json:"offerSdp"`
	ProofNonce string      `json:"proofNonce"` // secret: memory only, never logged
	ExpiresAt  int64       `json:"expiresAt"`
	ValidUntil int64       `json:"validUntil"`
	Limits     offerLimits `json:"limits"`
	ICEServers []iceServer `json:"iceServers"`
}

type rtcBlock struct {
	Enabled    bool        `json:"enabled"`
	Protocol   int         `json:"protocol"`
	Armed      bool        `json:"armed"`
	ArmedUntil int64       `json:"armedUntil"`
	Offers     []offer     `json:"offers"`
	Pending    int         `json:"pending"`
	ICEServers []iceServer `json:"iceServers"`
}

// apiError is a non-2xx answer of the website: {ok:false, error, reason}.
type apiError struct {
	status     int
	reason     string
	message    string
	retryAfter time.Duration
}

func (e *apiError) Error() string {
	return fmt.Sprintf("website HTTP %d %s: %s", e.status, e.reason, e.message)
}

type cloud struct {
	base     string
	deviceID string
	secret   string
	hc       *http.Client
}

func newCloud(base, deviceID, secret string) *cloud {
	// Short connect/TLS/header limits and a brief idle life: a display moved to another Wi-Fi must not
	// keep reusing a connection that died with the old network (that hung every poll for 45 s).
	tr := &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 15 * time.Second}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second, // the website holds a poll ≤ pollWaitS (8 s)
		IdleConnTimeout:       30 * time.Second,
		MaxIdleConns:          2,
		ForceAttemptHTTP2:     true,
	}
	return &cloud{base: base, deviceID: deviceID, secret: secret, hc: &http.Client{Timeout: 45 * time.Second, Transport: tr}}
}

func (c *cloud) post(ctx context.Context, action string, body map[string]any, out any) error {
	body["deviceId"] = c.deviceID
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/api/pi/sync?action="+action, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.secret)
	req.Header.Set("User-Agent", "n-signage-rtc/"+version)
	res, err := c.hc.Do(req)
	if err != nil {
		c.hc.CloseIdleConnections() // next attempt dials fresh (network may have changed)
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode < 200 || res.StatusCode > 299 {
		var e struct {
			Error  string `json:"error"`
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(data, &e)
		ae := &apiError{status: res.StatusCode, reason: e.Reason, message: e.Error}
		if s, err := strconv.Atoi(res.Header.Get("Retry-After")); err == nil && s > 0 {
			ae.retryAfter = time.Duration(s) * time.Second
		}
		return ae
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("website answer is not JSON: %w", err)
		}
	}
	return nil
}

// poll claims waiting offers; the website holds the call up to waitSeconds while the Pi is armed.
func (c *cloud) poll(ctx context.Context, waitSeconds int) (rtcBlock, error) {
	var r struct {
		RTC rtcBlock `json:"rtc"`
	}
	err := c.post(ctx, "rtc-poll", map[string]any{"waitSeconds": waitSeconds}, &r)
	return r.RTC, err
}

func (c *cloud) answer(ctx context.Context, sessionID, sdp string) error {
	return c.post(ctx, "rtc-answer", map[string]any{"sessionId": sessionID, "sdp": sdp}, nil)
}

func (c *cloud) refuse(ctx context.Context, sessionID, reason string) error {
	return c.post(ctx, "rtc-answer", map[string]any{"sessionId": sessionID, "error": map[string]string{"reason": reason}}, nil)
}

// report is best effort lifecycle telemetry (contract §4.5): a few retries on 5xx, then give up.
func (c *cloud) report(sessionID, state, reason string, files int, bytes int64) {
	body := map[string]any{"sessionId": sessionID, "state": state, "filesSaved": files, "bytesSaved": bytes}
	if reason != "" {
		body["reason"] = reason
	}
	for attempt := 0; attempt < 3; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		err := c.post(ctx, "rtc-report", body, nil)
		cancel()
		if err == nil {
			return
		}
		if ae, ok := err.(*apiError); ok && ae.status < 500 {
			logf("session %s: report %s refused (%s)", short(sessionID), state, ae.reason)
			return
		}
		time.Sleep(time.Duration(1<<attempt) * time.Second)
	}
}
