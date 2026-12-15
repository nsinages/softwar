package main

// Copy-paste signaling for Phase 0 (no website involved).
// A token is "NS0:" + base64url(deflate-raw(JSON)), wrapped at 76 characters per line
// so it can be pasted into an SSH terminal (Linux limits one input line to 4,096 bytes).

import (
	"bufio"
	"bytes"
	"compress/flate"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

const tokenPrefix = "NS0:"

type offerToken struct {
	V         int      `json:"v"`
	SDP       string   `json:"sdp"`
	SessionID string   `json:"sessionId"`
	RunID     string   `json:"runId"`
	Key       string   `json:"key"`  // throwaway AES-256 key, base64url, generated per run by the test page
	ICE       []string `json:"ice"`  // STUN URLs the page used; the Pi uses the same list
	Size      int64    `json:"size"` // bytes the page will send (for the free-space check)
}

type answerToken struct {
	V   int    `json:"v"`
	SDP string `json:"sdp"`
}

func encodeToken(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	var buf bytes.Buffer
	w, _ := flate.NewWriter(&buf, flate.BestCompression)
	w.Write(raw)
	w.Close()
	s := tokenPrefix + base64.RawURLEncoding.EncodeToString(buf.Bytes())
	var out strings.Builder
	for len(s) > 76 {
		out.WriteString(s[:76])
		out.WriteByte('\n')
		s = s[76:]
	}
	out.WriteString(s)
	return out.String(), nil
}

func decodeToken(text string, v any) error {
	s := strings.Join(strings.Fields(text), "")
	if !strings.HasPrefix(s, tokenPrefix) {
		return errors.New("this is not a Phase 0 token (it must start with " + tokenPrefix + ")")
	}
	data, err := base64.RawURLEncoding.DecodeString(s[len(tokenPrefix):])
	if err != nil {
		return fmt.Errorf("token is damaged (base64): %w", err)
	}
	raw, err := io.ReadAll(io.LimitReader(flate.NewReader(bytes.NewReader(data)), 64*1024))
	if err != nil {
		return fmt.Errorf("token is damaged (deflate): %w", err)
	}
	return json.Unmarshal(raw, v)
}

// readPasted reads lines from stdin until an empty line follows some content.
func readPasted() (string, error) {
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 64*1024), 64*1024)
	var b strings.Builder
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			if b.Len() > 0 {
				return b.String(), nil
			}
			continue
		}
		b.WriteString(line)
	}
	if err := sc.Err(); err != nil {
		return "", err
	}
	if b.Len() == 0 {
		return "", errors.New("nothing was pasted")
	}
	return b.String(), nil
}
