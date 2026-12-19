package main

// Binary framing of protocol "ns-upload/1" (docs/WEBRTC-REV4-CONTRACT.md §6.2). Must stay
// byte-identical with shared/rtcFrames.js on the website.
//
//	offset  size  field
//	0       1     type   0x01 CTRL (JSON) | 0x02 DATA (file bytes)
//	1       1     flags  bit0 = END (DATA only); every other bit 0
//	2       4     xfer   u32 big-endian; 0 = connection level, 1.. = one file transfer
//	6       …     payload: CTRL = UTF-8 JSON object with a string "t" (2…4096 bytes)
//	                       DATA = u32 big-endian sequence number, then 1…N file bytes

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"unicode/utf8"
)

const (
	tCtrl   byte = 0x01
	tData   byte = 0x02
	flagEnd byte = 0x01

	headerLen    = 6
	seqLen       = 4
	dataOverhead = headerLen + seqLen
	maxFrame     = 65536 // incl. header; Safari's SCTP limit
	minFrame     = 16384
	maxCtrlJSON  = 20480 // a lane offer/answer carries an SDP (≤ 16 KiB) + JSON escaping
)

// protoErr is a protocol violation with a contract reason code (§6.7).
type protoErr struct{ reason, msg string }

func (e *protoErr) Error() string { return e.reason + ": " + e.msg }

func perr(reason, msg string) *protoErr { return &protoErr{reason, msg} }

// frame is one decoded DataChannel message.
type frame struct {
	typ  byte
	end  bool
	xfer uint32
	seq  uint32         // DATA only
	data []byte         // DATA only (aliases the received buffer)
	msg  map[string]any // CTRL only (numbers as json.Number)
}

func (f frame) t() string { s, _ := f.msg["t"].(string); return s }

func encodeFrame(typ, flags byte, xfer uint32, payload []byte) []byte {
	b := make([]byte, headerLen+len(payload))
	b[0], b[1] = typ, flags
	binary.BigEndian.PutUint32(b[2:6], xfer)
	copy(b[headerLen:], payload)
	return b
}

// encodeCtrl marshals msg (a struct or map that carries "t") into one CTRL frame.
func encodeCtrl(xfer uint32, msg any) ([]byte, error) {
	raw, err := json.Marshal(msg)
	if err != nil {
		return nil, err
	}
	if len(raw) > maxCtrlJSON {
		return nil, perr("protocol", "control message too large")
	}
	return encodeFrame(tCtrl, 0, xfer, raw), nil
}

func encodeData(xfer, seq uint32, data []byte, end bool) []byte {
	var flags byte
	if end {
		flags = flagEnd
	}
	p := make([]byte, seqLen+len(data))
	binary.BigEndian.PutUint32(p, seq)
	copy(p[seqLen:], data)
	return encodeFrame(tData, flags, xfer, p)
}

// decodeFrame parses one received message; limit is the negotiated MAX_FRAME.
func decodeFrame(b []byte, limit int) (frame, *protoErr) {
	if len(b) < headerLen || len(b) > limit {
		return frame{}, perr("bad-frame", "frame size out of range")
	}
	f := frame{typ: b[0], xfer: binary.BigEndian.Uint32(b[2:6])}
	flags := b[1]
	switch f.typ {
	case tCtrl:
		if flags != 0 {
			return frame{}, perr("bad-frame", "flags on a CTRL frame")
		}
		raw := b[headerLen:]
		if len(raw) < 2 || len(raw) > maxCtrlJSON {
			return frame{}, perr("bad-frame", "control payload size")
		}
		if !utf8.Valid(raw) {
			return frame{}, perr("protocol", "control payload is not UTF-8")
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var m map[string]any
		if err := dec.Decode(&m); err != nil || m == nil || dec.More() {
			return frame{}, perr("protocol", "control payload is not a JSON object")
		}
		if _, ok := m["t"].(string); !ok {
			return frame{}, perr("protocol", `control message needs "t"`)
		}
		f.msg = m
	case tData:
		if flags&^flagEnd != 0 {
			return frame{}, perr("bad-frame", "unknown flag bits")
		}
		if f.xfer < 1 {
			return frame{}, perr("bad-frame", "DATA without a transfer id")
		}
		if len(b) < dataOverhead+1 {
			return frame{}, perr("bad-frame", "empty DATA frame")
		}
		f.end = flags&flagEnd != 0
		f.seq = binary.BigEndian.Uint32(b[headerLen:dataOverhead])
		f.data = b[dataOverhead:]
	default:
		return frame{}, perr("unknown-type", "unknown frame type")
	}
	return f, nil
}

// ---- typed access to CTRL fields (JSON numbers arrive as json.Number) ----

func str(m map[string]any, k string) (string, bool) { s, ok := m[k].(string); return s, ok }

// integer returns an exact integer field (no fractions, no exponent tricks beyond int64).
func integer(m map[string]any, k string) (int64, bool) {
	n, ok := m[k].(json.Number)
	if !ok {
		return 0, false
	}
	v, err := n.Int64()
	return v, err == nil
}
