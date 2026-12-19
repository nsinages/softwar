package main

import (
	"bytes"
	"encoding/base64"
	"testing"
)

// getThumb asks for one preview and joins its chunks (other connection messages are skipped).
func (b *browser) getThumb(id int, name string) ([]byte, string) {
	b.t.Helper()
	b.ctrl(0, map[string]any{"t": "thumb-get", "id": id, "name": name})
	var out []byte
	for want := 0; ; want++ {
		f := b.next("pong")
		if f.t() != "thumb" {
			b.t.Fatalf("expected thumb, got %v", f.msg)
		}
		if got, _ := integer(f.msg, "id"); got != int64(id) {
			b.t.Fatalf("thumb for id %d, want %d", got, id)
		}
		if f.msg["ok"] == false {
			r, _ := str(f.msg, "reason")
			return nil, r
		}
		i, _ := integer(f.msg, "i")
		n, _ := integer(f.msg, "n")
		if i != int64(want) || f.msg["mime"] != "image/jpeg" {
			b.t.Fatalf("chunk %v out of order or wrong mime", f.msg)
		}
		s, _ := str(f.msg, "data")
		part, err := base64.StdEncoding.DecodeString(s)
		must(b.t, err)
		out = append(out, part...)
		if size, _ := integer(f.msg, "size"); i == n-1 {
			if int64(len(out)) != size {
				b.t.Fatalf("joined %d bytes, size says %d", len(out), size)
			}
			return out, ""
		}
	}
}

func TestThumbnailsOverConnection(t *testing.T) {
	p := startPi(t)
	small := append([]byte{0xff, 0xd8}, randomBytes(3000)...)
	big := append([]byte{0xff, 0xd8}, randomBytes(70*1024+5)...) // 6 chunks
	p.api.thumbs["photo 1.jpg"] = small
	p.api.thumbs["clip.mp4"] = big
	b := newBrowser(t)
	b.connect(p)
	if h := b.hello(); h.msg["thumbs"] != true {
		t.Fatalf("hello does not announce thumbs: %v", h.msg)
	}
	if got, r := b.getThumb(1, "photo 1.jpg"); r != "" || !bytes.Equal(got, small) {
		t.Fatalf("small thumb: reason %q, %d bytes", r, len(got))
	}
	if got, r := b.getThumb(2, "clip.mp4"); r != "" || !bytes.Equal(got, big) {
		t.Fatalf("big thumb: reason %q, %d bytes", r, len(got))
	}
	if _, r := b.getThumb(3, "gone.jpg"); r != "not-found" {
		t.Fatalf("missing file: reason %q", r)
	}
	p.api.mu.Lock()
	calls := p.api.thumbN
	p.api.mu.Unlock()
	for i, bad := range []string{"../secret", ".hidden.jpg", "a/b.jpg", ""} {
		if _, r := b.getThumb(10+i, bad); r != "not-found" {
			t.Fatalf("name %q: reason %q", bad, r)
		}
	}
	p.api.mu.Lock()
	after := p.api.thumbN
	p.api.mu.Unlock()
	if after != calls {
		t.Fatal("a bad name reached the media API")
	}
	// an upload still works on the same connection afterwards
	if r := b.sendFile(1, "after.jpg", randomBytes(5000), nil); r.t() != "result" || r.msg["ok"] != true {
		t.Fatalf("upload after thumbs: %v", r.msg)
	}
}

func TestThumbNames(t *testing.T) {
	for name, want := range map[string]bool{"a.jpg": true, "My Video (1).mp4": true, "x.yt": true,
		"": false, ".a": false, "a/b": false, `a\b`: false, "a\x00b": false} {
		if thumbName(name) != want {
			t.Errorf("thumbName(%q) = %v", name, !want)
		}
	}
}
