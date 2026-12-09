package main

// Frame codec: the DataChannel framing proposed in docs/WEBRTC-CONTRACT.md §4.2.
//
//	offset 0  u8   type
//	offset 1  u8   flags  (bit0 = END, only on REQ_BODY / RES_BODY)
//	offset 2  u32  reqId  (big-endian; 0 = connection-level frame)
//	offset 6  ...  payload

import (
	"encoding/binary"
	"errors"
)

const (
	tReqHead byte = 0x01
	tReqBody byte = 0x02
	tResHead byte = 0x03
	tResBody byte = 0x04
	tHello   byte = 0x05
	tPing    byte = 0x06
	tPong    byte = 0x07
	tError   byte = 0x08
	tCancel  byte = 0x09

	flagEnd byte = 0x01

	headerLen = 6
	// MAX_FRAME from the contract: 64 KiB including the header, within every browser's SCTP limit.
	maxFrame = 65536
)

func encodeFrame(typ, flags byte, reqID uint32, payload []byte) []byte {
	b := make([]byte, headerLen+len(payload))
	b[0] = typ
	b[1] = flags
	binary.BigEndian.PutUint32(b[2:6], reqID)
	copy(b[headerLen:], payload)
	return b
}

func decodeFrame(b []byte) (typ, flags byte, reqID uint32, payload []byte, err error) {
	if len(b) < headerLen || len(b) > maxFrame {
		return 0, 0, 0, nil, errors.New("frame size out of range")
	}
	typ, flags = b[0], b[1]
	if typ < tReqHead || typ > tCancel {
		return 0, 0, 0, nil, errors.New("unknown frame type")
	}
	if flags&^flagEnd != 0 || (flags&flagEnd != 0 && typ != tReqBody && typ != tResBody) {
		return 0, 0, 0, nil, errors.New("invalid flags")
	}
	return typ, flags, binary.BigEndian.Uint32(b[2:6]), b[headerLen:], nil
}
