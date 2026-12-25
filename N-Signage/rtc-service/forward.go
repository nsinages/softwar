package main

// Hand a verified file to the Pi's own media API: ONE request, POST <api>/api/upload, multipart
// field "file" (contract §6.5 step 5). Never any other URL, method or host: this service is not a
// proxy. The body has an exact Content-Length (no chunked encoding), streamed from the temp file.
//
// A media API with /lan-ingest (app.py of the "unlimited" update) is told the temp file's name instead
// and MOVES it into the media folder: no second copy, no size limit.
//
// Accepted replies (2xx JSON), because Pi images differ:
//   REV4 app.py           {"saved": "<name>", "converted": bool}       (ffmpeg may convert a video first)
//   repo N-Signage/app    {"success": true, "filename": "<name>"}

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// The API converts non-H.264 video with ffmpeg before it answers: hours for a very long video
// (app.py has its own, shorter limit).
const apiTimeout = 12 * time.Hour

var savedNameRx = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._ ()-]{0,219}$`)

var apiClient = &http.Client{
	Timeout: apiTimeout,
	Transport: &http.Transport{
		Proxy:                 nil, // loopback only: never through an HTTP proxy
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		ResponseHeaderTimeout: apiTimeout,
		MaxIdleConns:          1,
	},
}

func quoteName(s string) string { return strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) }

// canIngest: does this Pi's media API take finished files over by name (GET <api>/lan-ingest)?
func canIngest(apiURL string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL+"/lan-ingest", nil)
	if err != nil {
		return false
	}
	res, err := apiClient.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	var j struct {
		Ingest bool `json:"ingest"`
	}
	return res.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(res.Body, 1024)).Decode(&j) == nil && j.Ingest
}

// ingestToMediaAPI hands the verified temp file over by name; same results as uploadToMediaAPI.
func ingestToMediaAPI(ctx context.Context, apiURL, path, name string) (savedAs, reason, message string) {
	body, _ := json.Marshal(map[string]string{"part": filepath.Base(path), "name": name})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, apiURL+"/lan-ingest", bytes.NewReader(body))
	if err != nil {
		return "", "processing-failed", ""
	}
	req.Header.Set("Content-Type", "application/json")
	return askMediaAPI(ctx, req)
}

// uploadToMediaAPI returns the saved name, or a contract reason code (+ customer message).
func uploadToMediaAPI(ctx context.Context, apiURL, path, name, mime string, size int64) (savedAs, reason, message string) {
	f, err := os.Open(path)
	if err != nil {
		return "", "processing-failed", "The display could not read the received file."
	}
	defer f.Close()

	var head, tail bytes.Buffer
	mw := multipart.NewWriter(&head)
	h := textproto.MIMEHeader{}
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename="%s"`, quoteName(name)))
	h.Set("Content-Type", mime)
	if _, err := mw.CreatePart(h); err != nil {
		return "", "processing-failed", ""
	}
	tw := multipart.NewWriter(&tail)
	_ = tw.SetBoundary(mw.Boundary())
	_ = tw.Close() // writes "\r\n--<boundary>--\r\n"
	body := io.MultiReader(&head, io.LimitReader(f, size), &tail)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, apiURL+"/api/upload", body)
	if err != nil {
		return "", "processing-failed", ""
	}
	req.ContentLength = int64(head.Len()) + size + int64(tail.Len())
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return askMediaAPI(ctx, req)
}

// askMediaAPI sends the request and reads the API's answer.
func askMediaAPI(ctx context.Context, req *http.Request) (savedAs, reason, message string) {
	req.Header.Set("User-Agent", serviceName+"/"+version)

	res, err := apiClient.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return "", "cancelled", ""
		}
		if errors.Is(err, syscall.ECONNREFUSED) || isTimeout(err) {
			return "", "pi-api-unreachable", ""
		}
		var op *net.OpError
		if errors.As(err, &op) {
			return "", "pi-api-unreachable", ""
		}
		return "", "processing-failed", "The display's media service closed the connection."
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 64*1024))
	var j struct {
		Saved    string `json:"saved"`
		Filename string `json:"filename"`
		SavedAs  string `json:"savedAs"`
		Error    string `json:"error"`
	}
	_ = json.Unmarshal(raw, &j)
	if res.StatusCode < 200 || res.StatusCode > 299 {
		msg := strings.TrimSpace(j.Error)
		if len(msg) > 200 {
			msg = msg[:200]
		}
		switch res.StatusCode {
		case http.StatusInsufficientStorage:
			return "", "insufficient-storage", msg
		case http.StatusRequestEntityTooLarge:
			return "", "too-large", msg
		}
		if msg == "" {
			msg = fmt.Sprintf("The display's media service answered HTTP %d.", res.StatusCode)
		}
		return "", "processing-failed", msg
	}
	for _, n := range []string{j.Saved, j.Filename, j.SavedAs} {
		if n != "" {
			if !savedNameRx.MatchString(n) || strings.Contains(n, "..") {
				return "", "processing-failed", "The display's media service returned an unexpected file name."
			}
			return n, "", ""
		}
	}
	return "", "processing-failed", "The display's media service did not say which file it saved."
}

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}
