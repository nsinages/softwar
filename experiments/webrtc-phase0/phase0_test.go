package main

import (
	"bufio"
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestFrameGoldenVectors(t *testing.T) {
	cases := []struct {
		name    string
		typ     byte
		flags   byte
		id      uint32
		payload []byte
		hex     string
	}{
		{"ping", tPing, 0, 0, []byte{0, 0, 1, 0x9b, 0x0e, 0x0f, 0x1a, 0x2b}, "0600000000000000019b0e0f1a2b"},
		{"pong", tPong, 0, 0, []byte{0, 0, 1, 0x9b, 0x0e, 0x0f, 0x1a, 0x2b}, "0700000000000000019b0e0f1a2b"},
		{"cancel", tCancel, 0, 7, nil, "090000000007"},
		{"last body slice", tReqBody, flagEnd, 258, []byte("ab"), "0201000001026162"},
	}
	for _, c := range cases {
		got := hex.EncodeToString(encodeFrame(c.typ, c.flags, c.id, c.payload))
		if got != c.hex {
			t.Errorf("%s: encoded %s, want %s", c.name, got, c.hex)
		}
		raw, _ := hex.DecodeString(c.hex)
		typ, flags, id, payload, err := decodeFrame(raw)
		if err != nil || typ != c.typ || flags != c.flags || id != c.id || !bytes.Equal(payload, c.payload) {
			t.Errorf("%s: decode mismatch (err %v)", c.name, err)
		}
	}
	bad := map[string][]byte{
		"too short":          {0x06, 0, 0, 0, 0},
		"unknown type":       {0x0a, 0, 0, 0, 0, 0},
		"END on head":        {0x01, 0x01, 0, 0, 0, 1},
		"reserved flag":      {0x02, 0x02, 0, 0, 0, 1},
		"larger than 64 KiB": make([]byte, maxFrame+1),
	}
	bad["larger than 64 KiB"][0] = tReqBody
	for name, raw := range bad {
		if _, _, _, _, err := decodeFrame(raw); err == nil {
			t.Errorf("%s: accepted, want refusal", name)
		}
	}
}

// TestLoopbackTransfer runs the real "receive" command on this machine, pastes an offer into it
// through stdin, and plays the browser with a Pion client.
func TestLoopbackTransfer(t *testing.T) {
	dataDir, resultsDir := t.TempDir(), t.TempDir()
	inR, inW, _ := os.Pipe()
	outR, outW, _ := os.Pipe()
	oldIn, oldOut := os.Stdin, os.Stdout
	os.Stdin, os.Stdout = inR, outW
	defer func() { os.Stdin, os.Stdout = oldIn, oldOut }()
	lines := make(chan string, 4096)
	go func() {
		sc := bufio.NewScanner(outR)
		for sc.Scan() {
			lines <- sc.Text()
		}
		close(lines)
	}()

	// --- the "browser"
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	ordered := true
	dc, _ := pc.CreateDataChannel("ns-v1", &webrtc.DataChannelInit{Ordered: &ordered})
	frames := make(chan []byte, 1024)
	opened := make(chan struct{})
	dc.OnOpen(func() { close(opened) })
	dc.OnMessage(func(m webrtc.DataChannelMessage) { frames <- m.Data })
	offer, _ := pc.CreateOffer(nil)
	gathered := webrtc.GatheringCompletePromise(pc)
	pc.SetLocalDescription(offer)
	<-gathered

	key := make([]byte, 32)
	rand.Read(key)
	idBytes := make([]byte, 16)
	rand.Read(idBytes)
	runID := base64.RawURLEncoding.EncodeToString(idBytes)
	const sessionID = "test-session-0001"
	const size = 10_000_000
	tok, _ := encodeToken(offerToken{V: 1, SDP: pc.LocalDescription().SDP, SessionID: sessionID, RunID: runID,
		Key: base64.RawURLEncoding.EncodeToString(key), Size: size})
	fmt.Fprint(inW, tok+"\n\n")

	finished := make(chan struct{})
	go func() {
		runReceive([]string{"-data", dataDir, "-results", resultsDir, "-watch", "", "-connect-timeout", "30s"})
		close(finished)
	}()

	// --- read the answer the receiver prints
	var ans strings.Builder
	collecting := false
	timeout := time.After(20 * time.Second)
collect:
	for {
		select {
		case l, ok := <-lines:
			if !ok {
				t.Fatal("receiver output ended before the answer")
			}
			if strings.HasPrefix(l, tokenPrefix) {
				collecting = true
			}
			if collecting {
				if strings.TrimSpace(l) == "" {
					break collect
				}
				ans.WriteString(l)
			}
		case <-timeout:
			t.Fatal("no answer printed within 20 s")
		}
	}
	var output []string
	go func() {
		for l := range lines {
			output = append(output, l)
		}
	}()
	var answer answerToken
	if err := decodeToken(ans.String(), &answer); err != nil {
		t.Fatalf("answer token: %v", err)
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-opened:
	case <-time.After(15 * time.Second):
		t.Fatal("DataChannel did not open")
	}

	send := func(typ, flags byte, id uint32, p []byte) {
		if err := dc.Send(encodeFrame(typ, flags, id, p)); err != nil {
			t.Fatalf("send: %v", err)
		}
	}
	recv := func() (byte, byte, uint32, []byte) {
		select {
		case f := <-frames:
			typ, fl, id, p, err := decodeFrame(f)
			if err != nil {
				t.Fatalf("bad frame from receiver: %v", err)
			}
			return typ, fl, id, p
		case <-time.After(15 * time.Second):
			t.Fatal("no frame from receiver within 15 s")
		}
		return 0, 0, 0, nil
	}

	// HELLO
	hello, _ := json.Marshal(map[string]any{"proto": 1, "sessionId": sessionID, "client": "go-test"})
	send(tHello, 0, 0, hello)
	if typ, _, _, p := recv(); typ != tHello || !strings.Contains(string(p), sessionID) {
		t.Fatalf("expected HELLO with the session id, got type %d %s", typ, p)
	}

	var reqID uint32
	do := func(method, path string, body []byte) (int, map[string]any) {
		reqID++
		head, _ := json.Marshal(reqHead{Method: method, Path: path,
			Headers: map[string]string{"authorization": "Bearer phase0-test"}, BodyLength: len(body)})
		send(tReqHead, 0, reqID, head)
		for o := 0; o < len(body); o += maxFrame - headerLen {
			end := min(len(body), o+maxFrame-headerLen)
			fl := byte(0)
			if end == len(body) {
				fl = flagEnd
			}
			send(tReqBody, fl, reqID, body[o:end])
		}
		var status, want int
		var got []byte
		for {
			typ, fl, id, p := recv()
			if id != reqID && typ != tPong {
				t.Fatalf("frame for request %d while waiting for %d", id, reqID)
			}
			switch typ {
			case tError:
				var e map[string]any
				json.Unmarshal(p, &e)
				return -1, e
			case tResHead:
				var h struct {
					Status     int `json:"status"`
					BodyLength int `json:"bodyLength"`
				}
				json.Unmarshal(p, &h)
				status, want = h.Status, h.BodyLength
				if want == 0 {
					return status, nil
				}
			case tResBody:
				got = append(got, p...)
				if fl&flagEnd != 0 {
					if len(got) != want {
						t.Fatalf("response body %d bytes, head said %d", len(got), want)
					}
					var m map[string]any
					json.Unmarshal(got, &m)
					return status, m
				}
			}
		}
	}

	// a refused request is non-fatal and its body frames are discarded
	if st, e := do("PUT", "/v1/elsewhere", make([]byte, 32)); st != -1 || e["reason"] != "bad-path" {
		t.Fatalf("bad path: got %d %v", st, e)
	}

	block, _ := aes.NewCipher(key)
	aead, _ := cipher.NewGCM(block)
	encrypt := func(i int, plain []byte) []byte {
		nonce := make([]byte, 12)
		binary.BigEndian.PutUint32(nonce[8:], uint32(i))
		return aead.Seal(nil, nonce, plain, []byte(fmt.Sprintf("phase0|%s|%d", runID, i)))
	}
	const chunk = 4 * 1024 * 1024
	n := (size + chunk - 1) / chunk
	plains := make([][]byte, n)
	var hashes []byte
	for i := range plains {
		plains[i] = make([]byte, min(chunk, size-i*chunk))
		rand.Read(plains[i])
		h := sha256.Sum256(plains[i])
		hashes = append(hashes, h[:]...)
	}
	chunkPath := func(i int) string { return fmt.Sprintf("/v1/transfers/%s/chunks/%d", runID, i) }

	// out of order → 409 with nextIndex 0
	if st, m := do("PUT", chunkPath(1), encrypt(1, plains[1])); st != 409 || m["nextIndex"] != float64(0) {
		t.Fatalf("out of order: got %d %v", st, m)
	}
	// wrong key material (tampered chunk) → 400 decrypt-failed
	bad := encrypt(0, plains[0])
	bad[100] ^= 1
	if st, m := do("PUT", chunkPath(0), bad); st != 400 || m["reason"] != "decrypt-failed" {
		t.Fatalf("tampered chunk: got %d %v", st, m)
	}
	for i := range plains {
		st, m := do("PUT", chunkPath(i), encrypt(i, plains[i]))
		if st != 200 || m["nextIndex"] != float64(i+1) {
			t.Fatalf("chunk %d: got %d %v", i, st, m)
		}
	}
	st, m := do("GET", "/v1/transfers/"+runID, nil)
	want := sha256.Sum256(hashes)
	if st != 200 || m["digest"] != hex.EncodeToString(want[:]) || m["receivedBytes"] != float64(size) {
		t.Fatalf("status: got %d %v", st, m)
	}

	pc.Close()
	select {
	case <-finished:
	case <-time.After(15 * time.Second):
		t.Fatal("receiver did not finish after the channel closed")
	}
	results, _ := filepath.Glob(filepath.Join(resultsDir, "run-*.json"))
	if len(results) != 1 {
		t.Fatalf("expected one summary file, found %d", len(results))
	}
	var sum summary
	data, _ := os.ReadFile(results[0])
	json.Unmarshal(data, &sum)
	if sum.Chunks != int64(n) || !sum.Verified || sum.Digest != hex.EncodeToString(want[:]) {
		t.Fatalf("summary: %+v", sum)
	}
	if left, _ := filepath.Glob(filepath.Join(dataDir, "phase0-*.bin")); len(left) != 0 {
		t.Fatalf("test file not removed: %v", left)
	}
	t.Logf("loopback ok: %d chunks, %.1f MB, end reason %q, route %s", sum.Chunks, sum.EncryptedMB, sum.EndReason, sum.CandidatePair)
}
