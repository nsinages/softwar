package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// openLane runs the in-band lane handshake like the website does and returns the lane's channel.
func (b *browser) openLane(n int) *webrtc.DataChannel {
	b.t.Helper()
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	must(b.t, err)
	b.t.Cleanup(func() { _ = pc.Close() })
	ordered := true
	dc, err := pc.CreateDataChannel(laneLabel, &webrtc.DataChannelInit{Ordered: &ordered})
	must(b.t, err)
	opened := make(chan struct{})
	dc.OnOpen(func() { close(opened) })
	o, err := pc.CreateOffer(nil)
	must(b.t, err)
	gathered := webrtc.GatheringCompletePromise(pc)
	must(b.t, pc.SetLocalDescription(o))
	<-gathered
	b.ctrl(0, map[string]any{"t": "lane-offer", "lane": n, "sdp": pc.LocalDescription().SDP})
	ans := b.next("ack", "status")
	if ans.t() != "lane-answer" {
		b.t.Fatalf("expected lane-answer, got %v", ans.msg)
	}
	if got, _ := integer(ans.msg, "lane"); got != int64(n) {
		b.t.Fatalf("answer for lane %d, want %d", got, n)
	}
	sdp, _ := str(ans.msg, "sdp")
	must(b.t, pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}))
	select {
	case <-opened:
	case <-time.After(20 * time.Second):
		b.t.Fatal("lane did not open")
	}
	return dc
}

// sendStriped sends a file striped over the main channel and lanes (frames in a scrambled order);
// dropAfter > 0 closes lanes[0] after that many frames and resends its frames on the main channel.
func (b *browser) sendStriped(xfer uint32, content []byte, lanes []*webrtc.DataChannel, dropAfter int) frame {
	b.t.Helper()
	sum := sha256.Sum256(content)
	b.ctrl(xfer, map[string]any{"t": "file-start", "name": "clip.mp4", "size": len(content), "mime": "video/mp4", "sha256": hex.EncodeToString(sum[:]), "striped": true})
	acc := b.next()
	if acc.t() != "file-accept" {
		return acc
	}
	window, _ := integer(acc.msg, "window")
	per := maxFrame - dataOverhead
	n := (len(content) + per - 1) / per
	order := make([]int, 0, n)
	for i := n - 1; i >= 0; i -= 2 { // scrambled: odd indices backwards, then even ones
		order = append(order, i)
	}
	for i := n - 2; i >= 0; i -= 2 {
		order = append(order, i)
	}
	chans := append([]*webrtc.DataChannel{b.dc}, lanes...)
	var sent, acked int64
	onLane0 := []int{}
	for k, idx := range order {
		piece := content[idx*per : min(len(content), (idx+1)*per)]
		for sent-acked+int64(len(piece)) > window {
			f := b.next()
			if f.t() == "result" {
				return f
			}
			if f.t() == "ack" {
				acked, _ = integer(f.msg, "received")
			}
		}
		c := chans[k%len(chans)]
		if dropAfter > 0 && k == dropAfter {
			_ = lanes[0].Close()
			time.Sleep(200 * time.Millisecond)
			for _, j := range onLane0 { // presumed lost: resend on the main channel
				must(b.t, b.dc.Send(encodeData(xfer, uint32(j), content[j*per:min(len(content), (j+1)*per)], false)))
			}
			chans = []*webrtc.DataChannel{b.dc}
			c = b.dc
		}
		if c == lanes0(lanes) && dropAfter > 0 {
			onLane0 = append(onLane0, idx)
		}
		must(b.t, c.Send(encodeData(xfer, uint32(idx), piece, false)))
		sent += int64(len(piece))
	}
	return b.next("ack", "status")
}

func lanes0(l []*webrtc.DataChannel) *webrtc.DataChannel {
	if len(l) == 0 {
		return nil
	}
	return l[0]
}

func TestStripedUploadOverLanes(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	h := b.hello()
	if l, _ := integer(h.msg, "lanes"); l != maxLanes {
		t.Fatalf("hello must announce lanes=%d: %v", maxLanes, h.msg)
	}
	lanes := []*webrtc.DataChannel{b.openLane(1), b.openLane(2), b.openLane(3)}
	for i, size := range []int{1, 65526, 65527, 5*1024*1024 + 777} {
		content := randomBytes(size)
		r := b.sendStriped(uint32(i+1), content, lanes, 0)
		sum := sha256.Sum256(content)
		if r.t() != "result" || r.msg["ok"] != true || r.msg["sha256"] != hex.EncodeToString(sum[:]) {
			t.Fatalf("file %d (%d bytes) result: %v", i, size, r.msg)
		}
		if !bytes.Equal(p.api.saved[r.msg["savedAs"].(string)], content) {
			t.Fatalf("media API got different bytes for file %d", i)
		}
	}
	// a lane closing mid-file: its frames are resent on the main channel; duplicates are ignored
	content := randomBytes(3*1024*1024 + 5)
	r := b.sendStriped(9, content, lanes, 20)
	if r.t() != "result" || r.msg["ok"] != true || !bytes.Equal(p.api.saved[r.msg["savedAs"].(string)], content) {
		t.Fatalf("after a lane closed: %v", r.msg)
	}
	if left := p.tmpFiles(t); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
	b.ctrl(0, map[string]any{"t": "bye", "reason": "done"})
	p.site.waitReport(t, b.session, "closed")
}

func TestLaneRules(t *testing.T) {
	p := startPi(t)
	b := newBrowser(t)
	b.connect(p)
	b.hello()
	for _, m := range []map[string]any{
		{"t": "lane-offer", "lane": 0, "sdp": "v=0"},
		{"t": "lane-offer", "lane": maxLanes, "sdp": "v=0"},
		{"t": "lane-offer", "lane": 1, "sdp": "not an sdp"},
	} {
		b.ctrl(0, m)
		if r := b.next(); r.t() != "lane-refused" {
			t.Fatalf("%v: expected lane-refused, got %v", m, r.msg)
		}
	}
	b.openLane(1)
	// striped frame of the wrong length is a bad sequence; nothing is saved
	content := randomBytes(200_000)
	sum := sha256.Sum256(content)
	b.ctrl(1, map[string]any{"t": "file-start", "name": "a.mp4", "size": len(content), "mime": "video/mp4", "sha256": hex.EncodeToString(sum[:]), "striped": true})
	if a := b.next(); a.t() != "file-accept" {
		t.Fatalf("accept: %v", a.msg)
	}
	b.data(1, 0, content[:100], false)
	if r := b.next("ack"); r.t() != "result" || r.msg["reason"] != "bad-sequence" {
		t.Fatalf("expected bad-sequence, got %v", r.msg)
	}
	// a checksum mismatch on a striped file is still refused
	bad := append([]byte(nil), content...)
	bad[150_000] ^= 1
	b.ctrl(2, map[string]any{"t": "file-start", "name": "b.mp4", "size": len(content), "mime": "video/mp4", "sha256": hex.EncodeToString(sum[:]), "striped": true})
	b.next()
	per := maxFrame - dataOverhead
	for i := 0; i*per < len(bad); i++ {
		b.data(2, uint32(i), bad[i*per:min(len(bad), (i+1)*per)], false)
	}
	if r := b.next("ack", "status"); r.t() != "result" || r.msg["reason"] != "checksum-mismatch" {
		t.Fatalf("expected checksum-mismatch, got %v", r.msg)
	}
	if len(p.api.saved) != 0 {
		t.Fatal("nothing may be saved")
	}
}
