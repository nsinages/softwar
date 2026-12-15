# WebRTC Phase 0 experiment (test only)

The throughput and Pi-load test from [docs/WEBRTC-DIRECT-PLAN.md](../../docs/WEBRTC-DIRECT-PLAN.md) §9,
using the framing proposed in [docs/WEBRTC-CONTRACT.md](../../docs/WEBRTC-CONTRACT.md) §4.

**Isolation.** This folder is not part of the website build, the Pi installer or any N-Signage
service.

- The Pi binary runs **by hand in an SSH terminal**. It has no systemd unit and is not started
  at boot.
- It writes only into its own folder: `~/webrtc-phase0/data` for a temporary test file,
  deleted after each run, and `~/webrtc-phase0/results` for summaries.
- It does not contact `receiver.py`, the website, Cloudflare or the cloud agent.
- It reads MPV's CPU use from `/proc` and nothing else about MPV.
- The encryption key is generated at random by the test page for each run. It is not a
  production key or a credential.

## Files

| File | Purpose |
|---|---|
| `main.go` | entry point. `phase0 receive` runs on the Pi; `phase0 page` runs on the PC and serves the test page |
| `receive.go` | Pion answerer, DataChannel protocol, test sink (AES-256-GCM decrypt, SHA-256, write + fsync, as `receiver.py` does) |
| `frames.go` | 6-byte frame header (type, flags, big-endian reqId) |
| `signal.go` | copy-paste tokens: `NS0:` + base64url(deflate(JSON)), wrapped at 76 characters |
| `stats.go`, `procstats.go` | per-second samples and the summary (CPU, RSS, MPV CPU, temperature) |
| `freespace_*.go` | free-space check before the run |
| `web/` | the browser test page, embedded into the binary |
| `phase0_test.go` | frame test vectors, plus a loopback test that runs the real `receive` code against a Pion client |
| `build.ps1` | runs the tests, then builds both binaries into `dist/` |

## Build (Windows development PC, PowerShell, in this folder)

```powershell
cd D:\N-sinages\N-signageV2\experiments\webrtc-phase0
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

It prints both files with their SHA-256. For the Pi build, the script sets `GOOS=linux`,
`GOARCH=arm64` and `CGO_ENABLED=0`. The result is a static binary with no dependencies on
the Pi. Go builds are reproducible, so the same source and Go version give the same hash.

## Run

You need two windows open at the same time.

**PC window A** (PowerShell, this folder) serves the test page:
```powershell
.\dist\phase0-windows-amd64.exe page
```
Open **http://127.0.0.1:8765/** in Chrome or Edge. It must be that address: browsers allow
the needed APIs only on localhost or https.

**PC window B**, an SSH session to the Pi, runs the receiver:
```bash
cd ~/webrtc-phase0 && ./phase0 receive
```

Then:
1. Page: choose the settings, then **Create offer**, then **Copy offer**.
2. Window B: paste, then press **Enter on an empty line**. The Pi prints an `NS0:` answer.
3. Copy **all** the answer lines into box 3 of the page, then click **Connect**. The status
   shows the route, for example `browser host ↔ Pi host over udp`.
4. Click **Start transfer**. The Pi prints one line per second. At the end it prints a
   summary, saves it to `results/run-*.json` and exits. The page shows its own result JSON,
   including `integrityOk`.

Run `./phase0 receive -h` for options:

| Option | Default | Use |
|---|---|---|
| `-fsync` | true | fsync after each chunk, as the receiver does |
| `-watch` | mpv | process whose CPU use is shown |
| `-sctp-recv-buffer` | Pion default (1 MiB) | larger SCTP window, for diagnosis only |
| `-keep` | false | keep the received test file |

## Test matrix

| Test | PC network | Page settings | Measures | Gate |
|---|---|---|---|---|
| **T1 (main)** | same LAN as the Pi | 500 MB, STUN on, prefetch off, 65,536-byte frames | a, c, d, e | **avg ≥ 3 MB/s, peak RSS < 128 MB, no visible MPV stutter** |
| T2 (mDNS) | same LAN | 200 MB, **STUN off** | f: connects using only the browser's `*.local` host candidate | must connect |
| T3 (mobile) | PC on a **phone hotspot**; Pi on its normal network | 200 MB, STUN on | b: does a direct path exist through mobile CGNAT? | recorded only |
| T4 (diagnosis, only if T1 fails) | same LAN | T1 with prefetch on, or 16,384-byte frames, or `-sctp-recv-buffer 4194304` | where the bottleneck is | — |

**MPV during T1.** Before starting, make sure the display is playing a **1080p video** from
its normal playlist; `pgrep -a mpv` must show a process. During the transfer, watch the
screen for stutter, frozen frames or audio drop-outs, and watch the `mpv CPU` column.
Write down what you see. The tool can't judge smoothness itself.

## Clean-up (Pi)

```bash
rm -rf ~/webrtc-phase0
```

Nothing else was installed or changed.
