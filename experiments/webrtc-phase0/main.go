// Command phase0 is the N-Signage WebRTC Phase 0 experiment (docs/WEBRTC-DIRECT-PLAN.md §9).
//
//	phase0 receive   on the Raspberry Pi: answer one pasted offer and measure the transfer
//	phase0 page      on the development PC: serve the browser test page on 127.0.0.1
//
// Test only. It does not talk to the N-Signage website, receiver.py or any service.
package main

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
)

const version = "0.1.0-phase0"

//go:embed web
var webFiles embed.FS

func main() {
	log.SetFlags(log.Ltime)
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	switch os.Args[1] {
	case "receive":
		runReceive(os.Args[2:])
	case "page":
		runPage(os.Args[2:])
	case "version":
		fmt.Println(version)
	default:
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `usage:
  phase0 receive [flags]   on the Pi   (phase0 receive -h for flags)
  phase0 page [-addr 127.0.0.1:8765]   on the development PC
  phase0 version`)
}

func runPage(args []string) {
	fl := flag.NewFlagSet("page", flag.ExitOnError)
	addr := fl.String("addr", "127.0.0.1:8765", "address to serve the test page on")
	fl.Parse(args)
	host, _, err := net.SplitHostPort(*addr)
	if err != nil {
		log.Fatalf("bad -addr: %v", err)
	}
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		log.Printf("warning: browsers allow the needed crypto APIs only on https or localhost; use 127.0.0.1")
	}
	sub, _ := fs.Sub(webFiles, "web")
	files := http.FileServer(http.FS(sub))
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		files.ServeHTTP(w, r)
	})
	fmt.Printf("Phase 0 test page: open http://%s/ in Chrome or Edge on this PC. Press Ctrl+C to stop.\n", *addr)
	log.Fatal(http.ListenAndServe(*addr, h))
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
