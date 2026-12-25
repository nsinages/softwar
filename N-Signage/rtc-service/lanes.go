package main

// Lanes (protocol ns-upload/1, extension "lanes", service 1.0.3): extra peer connections that
// carry DATA frames of the current file next to the main channel.
//
// Why: one SCTP association slows down hard on every lost packet; over a mobile network with
// ~1-2 % loss a single connection reaches only ~50 KB/s however fast the link is. Several
// associations each keep their own congestion window, so together they fill the link.
//
// How: after HELLO (which announces "lanes": maxLanes) the browser sends, on the authenticated
// main channel, {t:"lane-offer", lane:n, sdp}. The display answers {t:"lane-answer", lane:n, sdp}
// or {t:"lane-refused", lane:n}. The SDPs travel inside the DTLS-protected main channel, so the
// lane's DTLS fingerprint is as trustworthy as the session itself; no website request is needed.
// A lane carries only DATA frames ("ns-upload-lane" DataChannel, reliable + ordered); all control
// messages, acks and results stay on the main channel. A file sent "striped" places every DATA
// frame at seq × frame-payload, so frames may arrive in any order and over any lane; a frame that
// arrives twice (resent after a lane closed) is ignored.

import (
	"errors"
	"time"

	"github.com/pion/dtls/v3"
	"github.com/pion/webrtc/v4"
)

const (
	laneLabel = "ns-upload-lane"
	maxLanes  = 6 // channels per session including the main one
	// each lane is one slow association: a smaller receive buffer keeps 6 of them inside MemoryMax
	laneReceiveBuffer = 2 * 1024 * 1024
)

type lane struct {
	n      int
	pc     *webrtc.PeerConnection
	dc     *webrtc.DataChannel
	closed bool
}

// newPion builds a peer connection with the service's ICE/SCTP settings.
func newPion(servers []iceServer, receiveBuffer uint32) (*webrtc.PeerConnection, error) {
	se := webrtc.SettingEngine{}
	se.SetICEMulticastDNSMode(mdnsMode)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	se.SetSCTPMaxReceiveBufferSize(receiveBuffer)
	// The Pi 3 has no AES instructions: decrypting AES-GCM took half of the CPU time of an upload.
	// ChaCha20 is several times cheaper there; every browser supports it. AES stays as the fallback.
	se.SetDTLSCipherSuites(dtls.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256, dtls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256)
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	return api.NewPeerConnection(webrtc.Configuration{ICEServers: stunOnly(servers)})
}

// answerOffer applies a browser offer and returns the display's complete (vanilla ICE) answer.
func answerOffer(pc *webrtc.PeerConnection, offerSDP string) (string, error) {
	if srflxOnly {
		offerSDP = keepPublicCandidates(offerSDP)
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offerSDP}); err != nil {
		return "", err
	}
	ans, err := pc.CreateAnswer(nil)
	if err != nil {
		return "", err
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(ans); err != nil {
		return "", err
	}
	select { // every candidate (incl. the STUN-discovered public one) goes into the answer
	case <-gathered:
	case <-time.After(gatherTimeout):
	}
	sdp := sanitizeAnswer(pc.LocalDescription().SDP)
	if srflxOnly {
		sdp = keepPublicCandidates(sdp)
	}
	if err := validateSDP(sdp, "answer"); err != nil {
		return "", errors.New("own answer invalid: " + err.Error())
	}
	return sdp, nil
}

// onLaneOffer runs in its own goroutine (ICE gathering takes up to gatherTimeout).
func (p *peer) onLaneOffer(m map[string]any) {
	n64, _ := integer(m, "lane")
	n := int(n64)
	sdp, _ := str(m, "sdp")
	refuse := func(why string) {
		logf("session %s: lane %d refused (%s)", p.id, n, why)
		p.sendCtrl(0, map[string]any{"t": "lane-refused", "lane": n})
	}
	if n < 1 || n >= maxLanes {
		refuse("number")
		return
	}
	if err := validateSDP(sdp, "offer"); err != nil {
		refuse("offer: " + err.Error())
		return
	}
	p.mu.Lock()
	if p.closed || p.lanes[n] != nil {
		p.mu.Unlock()
		refuse("closed or duplicate")
		return
	}
	l := &lane{n: n}
	p.lanes[n] = l
	p.mu.Unlock()

	pc, err := newPion(p.o.ICEServers, laneReceiveBuffer)
	if err != nil {
		p.dropLane(l, "pion")
		refuse("pion")
		return
	}
	p.mu.Lock()
	l.pc = pc
	p.mu.Unlock()
	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		if st == webrtc.PeerConnectionStateFailed || st == webrtc.PeerConnectionStateClosed {
			p.dropLane(l, "connection "+st.String())
		}
	})
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		reliable := dc.Ordered() && dc.MaxRetransmits() == nil && dc.MaxPacketLifeTime() == nil
		p.mu.Lock()
		ok := dc.Label() == laneLabel && reliable && l.dc == nil && !l.closed
		if ok {
			l.dc = dc
		}
		p.mu.Unlock()
		if !ok {
			_ = dc.Close()
			return
		}
		dc.OnOpen(func() { logf("session %s: lane %d open (%s)", p.id, n, selectedPair(pc)) })
		dc.OnMessage(func(msg webrtc.DataChannelMessage) { p.onLaneMessage(l, msg) })
		dc.OnClose(func() { p.dropLane(l, "channel closed") })
	})
	answer, err := answerOffer(pc, sdp)
	if err != nil {
		p.dropLane(l, err.Error())
		refuse("answer")
		return
	}
	time.AfterFunc(connectTimeout, func() {
		p.mu.Lock()
		open := l.dc != nil && l.dc.ReadyState() == webrtc.DataChannelStateOpen
		p.mu.Unlock()
		if !open {
			p.dropLane(l, "connect-timeout")
		}
	})
	p.sendCtrl(0, map[string]any{"t": "lane-answer", "lane": n, "sdp": answer})
	logf("session %s: lane %d answered", p.id, n)
}

// onLaneMessage: a lane carries DATA frames only.
func (p *peer) onLaneMessage(l *lane, m webrtc.DataChannelMessage) {
	p.mu.Lock()
	limit := p.maxFrame
	p.mu.Unlock()
	if m.IsString {
		p.dropLane(l, "text message")
		return
	}
	f, perr := decodeFrame(m.Data, limit)
	if perr != nil || f.typ != tData {
		p.dropLane(l, "not a DATA frame")
		return
	}
	p.onStripedData(f, false)
}

// dropLane closes one lane; the session and its transfer go on (the browser resends that lane's frames).
func (p *peer) dropLane(l *lane, why string) {
	p.mu.Lock()
	if l.closed {
		p.mu.Unlock()
		return
	}
	l.closed = true
	if p.lanes[l.n] == l {
		delete(p.lanes, l.n)
	}
	dc, pc, sessionClosed := l.dc, l.pc, p.closed
	p.mu.Unlock()
	if !sessionClosed {
		logf("session %s: lane %d closed (%s)", p.id, l.n, why)
	}
	if dc != nil {
		_ = dc.Close()
	}
	if pc != nil {
		_ = pc.Close()
	}
}

func (p *peer) closeLanes() {
	p.mu.Lock()
	var ls []*lane
	for _, l := range p.lanes {
		ls = append(ls, l)
	}
	p.mu.Unlock()
	for _, l := range ls {
		p.dropLane(l, "session closed")
	}
}
