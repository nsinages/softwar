package main

// Media page from another network, besides previews (service 1.0.5+, contract §6.6c):
//
//	browser → {t:"freeze-get", id}                     Pi → {t:"freeze", id, ok:true, file}
//	browser → {t:"freeze-set", id, file|null}          Pi → {t:"freeze", id, ok, file | error}
//	browser → {t:"media-get", id, name}                Pi → {t:"media", id, i, n, size, mime, data} × n
//	                                                        or {t:"media", id, ok:false, reason}
//	browser → {t:"media-cancel", id}                   (preview window closed: the Pi stops sending)
//	browser → {t:"delete", id, files:[names]}          Pi → {t:"delete", id, ok:true, deleted, failed}   (1.0.6+)
//	                                                        or {t:"delete", id, ok:false, error}
//
// Freeze goes through the Pi's own lan_upload.py /lan-freeze on loopback (same checks, same
// data/freeze.json, never the website). The full file comes from the media API's GET /media/<name>,
// streamed in chunks, never held in memory.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const maxMediaGetBytes = 200 << 20 // a preview over the internet; bigger files only on the same Wi-Fi

var lanClient = &http.Client{Timeout: 20 * time.Second}

func requestID(m map[string]any) (int64, bool) {
	id, ok := integer(m, "id")
	return id, ok && id >= 1 && id <= 1<<31
}

// ---- Freeze ----------------------------------------------------------------------------------

func (p *peer) onFreeze(m map[string]any, set bool) {
	id, ok := requestID(m)
	if !ok {
		p.fatal("protocol", "freeze needs an id")
		return
	}
	var file any // nil = unfreeze
	if set {
		if v, present := m["file"]; present && v != nil {
			name, isStr := v.(string)
			if !isStr || !thumbName(name) {
				p.sendCtrl(0, map[string]any{"t": "freeze", "id": id, "ok": false, "error": "Only an image or a video can be frozen."})
				return
			}
			file = name
		}
	}
	p.touch()
	go func() {
		reply := p.callFreeze(set, file)
		reply["t"], reply["id"] = "freeze", id
		p.sendCtrl(0, reply)
	}()
}

func (p *peer) callFreeze(set bool, file any) map[string]any {
	fail := map[string]any{"ok": false, "error": "The display's media service did not answer. Try again in a moment."}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	method, body := http.MethodGet, io.Reader(nil)
	if set {
		raw, _ := json.Marshal(map[string]any{"deviceId": p.s.deviceID, "file": file})
		method, body = http.MethodPost, bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, p.s.cfg.apiURL+"/lan-freeze", body)
	if err != nil {
		return fail
	}
	if set {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := lanClient.Do(req)
	if err != nil {
		return fail
	}
	defer res.Body.Close()
	var data map[string]any
	if json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&data) != nil {
		data = map[string]any{}
	}
	if res.StatusCode == http.StatusNotFound && data["error"] == nil {
		return map[string]any{"ok": false, "error": "Freeze needs the newer software on this display (Freeze update)."}
	}
	if res.StatusCode != http.StatusOK {
		msg, _ := data["error"].(string)
		if msg == "" {
			msg = "The display answered HTTP " + strconv.Itoa(res.StatusCode) + "."
		}
		return map[string]any{"ok": false, "error": msg}
	}
	if d, _ := data["deviceId"].(string); d != p.s.deviceID {
		return map[string]any{"ok": false, "error": "The display's media service reported another device."}
	}
	name, _ := data["file"].(string)
	if name == "" {
		return map[string]any{"ok": true, "file": nil}
	}
	return map[string]any{"ok": true, "file": name}
}

// ---- Delete media files ------------------------------------------------------------------------

const maxDeleteFiles = 50 // names and answer fit one control frame

func (p *peer) onDelete(m map[string]any) {
	id, ok := requestID(m)
	if !ok {
		p.fatal("protocol", "delete needs an id")
		return
	}
	raw, _ := m["files"].([]any)
	valid := len(raw) > 0 && len(raw) <= maxDeleteFiles
	for _, v := range raw {
		name, isStr := v.(string)
		valid = valid && isStr && thumbName(name)
	}
	if !valid {
		p.sendCtrl(0, map[string]any{"t": "delete", "id": id, "ok": false, "error": "Bad file list."})
		return
	}
	p.touch()
	go func() {
		reply := p.callDelete(raw)
		reply["t"], reply["id"] = "delete", id
		p.sendCtrl(0, reply)
	}()
}

// callDelete asks the Pi's own lan_upload.py /lan-delete (same name checks, same media folder).
func (p *peer) callDelete(files []any) map[string]any {
	fail := map[string]any{"ok": false, "error": "The display could not delete the files."}
	raw, _ := json.Marshal(map[string]any{"deviceId": p.s.deviceID, "files": files})
	res, err := lanClient.Post(p.s.cfg.apiURL+"/lan-delete", "application/json", bytes.NewReader(raw))
	if err != nil {
		return fail
	}
	defer res.Body.Close()
	var data struct {
		DeviceID string           `json:"deviceId"`
		Deleted  []string         `json:"deleted"`
		Failed   []map[string]any `json:"failed"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 256<<10)).Decode(&data) != nil || data.DeviceID != p.s.deviceID {
		return fail
	}
	if data.Deleted == nil {
		data.Deleted = []string{}
	}
	if data.Failed == nil {
		data.Failed = []map[string]any{}
	}
	return map[string]any{"ok": true, "deleted": data.Deleted, "failed": data.Failed}
}

// ---- Full file for the preview window ----------------------------------------------------------

func (p *peer) onMediaGet(m map[string]any) {
	id, ok := requestID(m)
	if !ok {
		p.fatal("protocol", "media-get needs an id")
		return
	}
	name, _ := str(m, "name")
	if !thumbName(name) {
		p.sendCtrl(0, map[string]any{"t": "media", "id": id, "ok": false, "reason": "not-found"})
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	p.mu.Lock()
	if p.mediaCancel != nil { // one full file at a time per connection
		p.mu.Unlock()
		cancel()
		p.sendCtrl(0, map[string]any{"t": "media", "id": id, "ok": false, "reason": "busy"})
		return
	}
	p.mediaCancel, p.mediaID = cancel, id
	p.mu.Unlock()
	p.touch()
	go func() {
		defer func() {
			cancel()
			p.mu.Lock()
			if p.mediaID == id {
				p.mediaCancel, p.mediaID = nil, 0
			}
			p.mu.Unlock()
		}()
		if reason := p.streamMedia(ctx, id, name); reason != "" && ctx.Err() == nil {
			p.sendCtrl(0, map[string]any{"t": "media", "id": id, "ok": false, "reason": reason})
		}
	}()
}

func (p *peer) onMediaCancel(m map[string]any) {
	id, _ := integer(m, "id")
	p.mu.Lock()
	if p.mediaID == id && p.mediaCancel != nil {
		p.mediaCancel()
	}
	p.mu.Unlock()
}

func (p *peer) streamMedia(ctx context.Context, id int64, name string) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.s.cfg.apiURL+"/media/"+url.PathEscape(name), nil)
	if err != nil {
		return "unavailable"
	}
	res, err := (&http.Client{}).Do(req) // no overall timeout: a long video over a slow link; ctx ends it
	if err != nil {
		return "unavailable"
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return "not-found"
	}
	ct, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if res.StatusCode != http.StatusOK || !(strings.HasPrefix(ct, "image/") || strings.HasPrefix(ct, "video/")) {
		return "unavailable"
	}
	size := res.ContentLength
	if size <= 0 {
		return "unavailable"
	}
	if size > maxMediaGetBytes {
		return "too-large"
	}
	n := int((size + thumbChunk - 1) / thumbChunk)
	buf := make([]byte, thumbChunk)
	var sent int64
	for i := 0; i < n; i++ {
		want := min(int64(thumbChunk), size-sent)
		if _, err := io.ReadFull(res.Body, buf[:want]); err != nil {
			return "unavailable"
		}
		if !p.waitBuffer(ctx) {
			return ""
		}
		p.sendCtrl(0, map[string]any{
			"t": "media", "id": id, "i": i, "n": n, "size": size, "mime": ct,
			"data": base64.StdEncoding.EncodeToString(buf[:want]),
		})
		sent += want
		if i%64 == 0 {
			p.touch()
		}
	}
	p.touch()
	return ""
}

// waitBuffer blocks while the channel holds a lot of unsent data (uploads' acks first); false when
// the request was cancelled or the connection closed.
func (p *peer) waitBuffer(ctx context.Context) bool {
	for {
		p.mu.Lock()
		dc, closed := p.dc, p.closed
		p.mu.Unlock()
		if closed || dc == nil || ctx.Err() != nil {
			return false
		}
		if dc.BufferedAmount() < thumbBufferMax {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
}
