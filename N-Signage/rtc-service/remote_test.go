package main

import (
	"bytes"
	"encoding/base64"
	"testing"
)

// getMedia asks for a full file and joins its chunks; cancelAfter > 0 cancels after that many chunks.
func (b *browser) getMedia(id int, name string, cancelAfter int) ([]byte, string, string) {
	b.t.Helper()
	b.ctrl(0, map[string]any{"t": "media-get", "id": id, "name": name})
	var out []byte
	for k := 0; ; k++ {
		f := b.next("pong")
		if f.t() != "media" {
			b.t.Fatalf("expected media, got %v", f.msg)
		}
		if f.msg["ok"] == false {
			r, _ := str(f.msg, "reason")
			return nil, "", r
		}
		i, _ := integer(f.msg, "i")
		n, _ := integer(f.msg, "n")
		if i != int64(k) {
			b.t.Fatalf("chunk %d, want %d", i, k)
		}
		s, _ := str(f.msg, "data")
		part, err := base64.StdEncoding.DecodeString(s)
		must(b.t, err)
		out = append(out, part...)
		mime, _ := str(f.msg, "mime")
		if cancelAfter > 0 && k+1 == cancelAfter {
			b.ctrl(0, map[string]any{"t": "media-cancel", "id": id})
			return out, mime, "cancelled"
		}
		if i == n-1 {
			return out, mime, ""
		}
	}
}

func (b *browser) freeze(id int, set bool, file any) frame {
	b.t.Helper()
	m := map[string]any{"t": "freeze-get", "id": id}
	if set {
		m = map[string]any{"t": "freeze-set", "id": id, "file": file}
	}
	b.ctrl(0, m)
	f := b.next("pong")
	if f.t() != "freeze" {
		b.t.Fatalf("expected freeze, got %v", f.msg)
	}
	if got, _ := integer(f.msg, "id"); got != int64(id) {
		b.t.Fatalf("freeze reply for %d, want %d", got, id)
	}
	return f
}

func TestFullFileAndFreezeOverConnection(t *testing.T) {
	p := startPi(t)
	photo := randomBytes(300 * 1024)
	video := randomBytes(2*1024*1024 + 77)
	p.api.files["photo.jpg"] = photo
	p.api.files["clip.mp4"] = video
	b := newBrowser(t)
	b.connect(p)
	h := b.hello()
	if h.msg["media"] != true || h.msg["freeze"] != true {
		t.Fatalf("hello does not announce media/freeze: %v", h.msg)
	}
	if got, mime, r := b.getMedia(1, "photo.jpg", 0); r != "" || mime != "image/jpeg" || !bytes.Equal(got, photo) {
		t.Fatalf("photo: reason %q mime %q, %d bytes", r, mime, len(got))
	}
	if got, mime, r := b.getMedia(2, "clip.mp4", 0); r != "" || mime != "video/mp4" || !bytes.Equal(got, video) {
		t.Fatalf("video: reason %q mime %q, %d bytes", r, mime, len(got))
	}
	if _, _, r := b.getMedia(3, "gone.jpg", 0); r != "not-found" {
		t.Fatalf("missing: %q", r)
	}
	if _, _, r := b.getMedia(4, "../etc/passwd", 0); r != "not-found" {
		t.Fatalf("bad name: %q", r)
	}
	// cancel mid-file: the Pi stops sending, the connection stays usable
	if _, _, r := b.getMedia(5, "clip.mp4", 3); r != "cancelled" {
		t.Fatal("cancel")
	}
	b.ctrl(0, map[string]any{"t": "freeze-get", "id": 6})
	late := 0
	for {
		f := b.next("pong")
		if f.t() == "media" {
			late++
			continue
		}
		if f.t() != "freeze" || f.msg["ok"] != true || f.msg["file"] != nil {
			t.Fatalf("freeze-get after cancel: %v", f.msg)
		}
		break
	}
	if late > 100 { // 2 MiB = 171 chunks: a cancelled file must not be sent to the end
		t.Fatalf("%d chunks after cancel", late)
	}
	if f := b.freeze(7, true, "photo.jpg"); f.msg["ok"] != true || f.msg["file"] != "photo.jpg" {
		t.Fatalf("freeze: %v", f.msg)
	}
	p.api.mu.Lock()
	sent := p.api.lastFreeze
	p.api.mu.Unlock()
	if sent["deviceId"] != testDevice || sent["file"] != "photo.jpg" {
		t.Fatalf("Pi sent %v to /lan-freeze", sent)
	}
	if f := b.freeze(8, false, nil); f.msg["file"] != "photo.jpg" {
		t.Fatalf("freeze-get: %v", f.msg)
	}
	if f := b.freeze(9, true, "gone.jpg"); f.msg["ok"] != false || f.msg["error"] == nil {
		t.Fatalf("freeze of a missing file: %v", f.msg)
	}
	if f := b.freeze(10, true, "../x.jpg"); f.msg["ok"] != false {
		t.Fatalf("bad name: %v", f.msg)
	}
	if f := b.freeze(11, true, nil); f.msg["ok"] != true || f.msg["file"] != nil {
		t.Fatalf("unfreeze: %v", f.msg)
	}
	// uploads still work on the same connection
	if r := b.sendFile(1, "after.jpg", randomBytes(5000), nil); r.t() != "result" || r.msg["ok"] != true {
		t.Fatalf("upload after: %v", r.msg)
	}
}

func (b *browser) deleteFiles(id int, files any) frame {
	b.t.Helper()
	b.ctrl(0, map[string]any{"t": "delete", "id": id, "files": files})
	f := b.next("pong")
	if got, _ := integer(f.msg, "id"); f.t() != "delete" || got != int64(id) {
		b.t.Fatalf("expected delete reply %d, got %v", id, f.msg)
	}
	return f
}

func TestDeleteOverConnection(t *testing.T) {
	p := startPi(t)
	for _, n := range []string{"a.jpg", "b.mp4", "keep.jpg"} {
		p.api.files[n] = []byte("x")
	}
	b := newBrowser(t)
	b.connect(p)
	if h := b.hello(); h.msg["delete"] != true {
		t.Fatalf("hello does not announce delete: %v", h.msg)
	}
	f := b.deleteFiles(1, []string{"a.jpg", "b.mp4"})
	if d, _ := f.msg["deleted"].([]any); f.msg["ok"] != true || len(d) != 2 {
		t.Fatalf("delete: %v", f.msg)
	}
	many := make([]string, 51)
	for i := range many {
		many[i] = "keep.jpg"
	}
	for i, bad := range []any{[]string{"keep.jpg", "../x.jpg"}, []string{}, "keep.jpg", []any{5}, many} {
		if f := b.deleteFiles(2+i, bad); f.msg["ok"] != false {
			t.Fatalf("accepted %v: %v", bad, f.msg)
		}
	}
	p.api.mu.Lock()
	left := len(p.api.files)
	p.api.noDelete = true
	p.api.mu.Unlock()
	if left != 1 {
		t.Fatalf("%d files left, want keep.jpg only", left)
	}
	if f := b.deleteFiles(20, []string{"keep.jpg"}); f.msg["ok"] != false {
		t.Fatalf("older media service: %v", f.msg)
	}
	if r := b.sendFile(1, "after.jpg", randomBytes(5000), nil); r.t() != "result" || r.msg["ok"] != true {
		t.Fatalf("upload after: %v", r.msg)
	}
}
