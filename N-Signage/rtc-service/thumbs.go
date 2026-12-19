package main

// Media-page previews over the verified connection (service 1.0.4+, contract §6.6b).
//
//	browser → {t:"thumb-get", id, name}                       (connection level, xfer 0)
//	Pi      → {t:"thumb", id, i, n, size, mime, data}  × n    (base64 chunks of the JPEG)
//	Pi      → {t:"thumb", id, ok:false, reason}               not-found | unavailable | busy | too-large
//
// The JPEG is the one the Pi already makes for same-Wi-Fi previews: GET <apiURL>/lan-thumb/<name>
// (lan_upload.py: 480 px, first frame for videos, cached in data/thumbs). The browser keeps it only
// in memory. Nothing new is stored and the website never sees the bytes.

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
)

const (
	thumbChunk     = 12 * 1024 // raw bytes per CTRL message (16 KiB base64 < maxCtrlJSON)
	maxThumbBytes  = 1 << 20
	thumbParallel  = 2  // lan_upload renders previews one at a time anyway
	thumbQueueMax  = 64 // requests waiting per connection; more → "busy"
	thumbBufferMax = 1 << 20
)

// thumbTimeout covers making a video preview with ffmpeg on a Pi 3 (a var for tests).
var thumbTimeout = 60 * time.Second

var thumbClient = &http.Client{Timeout: 90 * time.Second}

// thumbName: a plain file name of the media folder (the media API checks it again).
func thumbName(name string) bool {
	if name == "" || len(name) > 255 || strings.HasPrefix(name, ".") || strings.ContainsAny(name, `/\`) {
		return false
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func (p *peer) onThumbGet(m map[string]any) {
	id, ok := integer(m, "id")
	if !ok || id < 1 || id > 1<<31 {
		p.fatal("protocol", "thumb-get needs an id")
		return
	}
	name, _ := str(m, "name")
	if !thumbName(name) {
		p.sendCtrl(0, map[string]any{"t": "thumb", "id": id, "ok": false, "reason": "not-found"})
		return
	}
	p.mu.Lock()
	if p.thumbSem == nil {
		p.thumbSem = make(chan struct{}, thumbParallel)
	}
	if p.thumbQueued >= thumbQueueMax {
		p.mu.Unlock()
		p.sendCtrl(0, map[string]any{"t": "thumb", "id": id, "ok": false, "reason": "busy"})
		return
	}
	p.thumbQueued++
	sem := p.thumbSem
	p.mu.Unlock()
	p.touch()
	go func() {
		defer func() {
			p.mu.Lock()
			p.thumbQueued--
			p.mu.Unlock()
		}()
		sem <- struct{}{}
		defer func() { <-sem }()
		if p.isClosed() {
			return
		}
		data, reason := p.fetchThumb(name)
		if reason != "" {
			p.sendCtrl(0, map[string]any{"t": "thumb", "id": id, "ok": false, "reason": reason})
			return
		}
		p.sendThumb(id, data)
		p.touch()
	}()
}

func (p *peer) isClosed() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closed
}

func (p *peer) fetchThumb(name string) ([]byte, string) {
	ctx, cancel := context.WithTimeout(context.Background(), thumbTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.s.cfg.apiURL+"/lan-thumb/"+url.PathEscape(name), nil)
	if err != nil {
		return nil, "unavailable"
	}
	res, err := thumbClient.Do(req)
	if err != nil {
		logf("session %s: preview of a file failed: %v", p.id, err)
		return nil, "unavailable"
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return nil, "not-found"
	}
	if res.StatusCode != http.StatusOK || !strings.HasPrefix(res.Header.Get("Content-Type"), "image/jpeg") {
		return nil, "unavailable"
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxThumbBytes+1))
	if err != nil {
		return nil, "unavailable"
	}
	if len(data) > maxThumbBytes {
		return nil, "too-large"
	}
	if len(data) == 0 {
		return nil, "unavailable"
	}
	return data, ""
}

func (p *peer) sendThumb(id int64, data []byte) {
	n := (len(data) + thumbChunk - 1) / thumbChunk
	for i := 0; i < n; i++ {
		// previews never crowd out an upload's acknowledgements: wait while the channel is full
		for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); {
			p.mu.Lock()
			dc, closed := p.dc, p.closed
			p.mu.Unlock()
			if closed || dc == nil {
				return
			}
			if dc.BufferedAmount() < thumbBufferMax {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		end := min((i+1)*thumbChunk, len(data))
		p.sendCtrl(0, map[string]any{
			"t": "thumb", "id": id, "i": i, "n": n, "size": len(data), "mime": "image/jpeg",
			"data": base64.StdEncoding.EncodeToString(data[i*thumbChunk : end]),
		})
	}
}
