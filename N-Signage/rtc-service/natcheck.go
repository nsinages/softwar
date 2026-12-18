package main

// `n-signage-rtc nat-check`: what kind of NAT is this network behind? Hole punching needs the router to
// keep ONE public port per local socket whatever the destination ("endpoint-independent mapping").
// A router that picks a new public port per destination ("symmetric") cannot be punched through by a
// peer that is itself behind a strict NAT. One UDP socket asks several STUN servers for its public
// address and compares the answers. The public IP is printed masked (first two parts only).

import (
	"fmt"
	"net"
	"os"
	"strings"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/stun/v4"
	"github.com/pion/webrtc/v4"
)

var natCheckServers = []string{
	"stun.cloudflare.com:3478",
	"global.stun.twilio.com:3478",
	"stun.l.google.com:19302",
	"stun1.l.google.com:19302",
	"stun.nextcloud.com:443",
	"stun.l.google.com:3478", // same server as :19302 on the usual port: tells a port-filtering firewall apart
}

type natAnswer struct {
	server string
	ip     net.IP
	port   int
	err    error
}

func maskIP(ip net.IP) string {
	if v4 := ip.To4(); v4 != nil {
		return fmt.Sprintf("%d.%d.x.x", v4[0], v4[1])
	}
	return "ipv6"
}

func stunQuery(conn *net.UDPConn, server string) natAnswer {
	a := natAnswer{server: server}
	raddr, err := net.ResolveUDPAddr("udp4", server)
	if err != nil {
		a.err = fmt.Errorf("dns: %v", err)
		return a
	}
	msg := stun.MustBuild(stun.TransactionID, stun.BindingRequest)
	buf := make([]byte, 1500)
	for try := 0; try < 3; try++ {
		if _, err = conn.WriteToUDP(msg.Raw, raddr); err != nil {
			a.err = err
			return a
		}
		_ = conn.SetReadDeadline(time.Now().Add(1500 * time.Millisecond))
		for {
			n, from, rerr := conn.ReadFromUDP(buf)
			if rerr != nil {
				a.err = fmt.Errorf("no reply")
				break
			}
			if !from.IP.Equal(raddr.IP) {
				continue
			}
			res := &stun.Message{Raw: append([]byte(nil), buf[:n]...)}
			if res.Decode() != nil || res.TransactionID != msg.TransactionID {
				continue
			}
			var xor stun.XORMappedAddress
			if xor.GetFrom(res) != nil {
				var m stun.MappedAddress
				if m.GetFrom(res) != nil {
					a.err = fmt.Errorf("bad reply")
					return a
				}
				a.ip, a.port, a.err = m.IP, m.Port, nil
				return a
			}
			a.ip, a.port, a.err = xor.IP, xor.Port, nil
			return a
		}
	}
	return a
}

// natCheck prints a report and returns 0 when hole punching should work from this network.
func natCheck() int {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		fmt.Println("cannot open a UDP socket:", err)
		return 2
	}
	defer conn.Close()
	local := conn.LocalAddr().(*net.UDPAddr).Port
	fmt.Printf("N-Signage NAT check (one UDP socket, local port %d)\n", local)
	var ok []natAnswer
	for _, s := range natCheckServers {
		a := stunQuery(conn, s)
		if a.err != nil {
			fmt.Printf("  %-30s %v\n", s, a.err)
			continue
		}
		fmt.Printf("  %-30s public %s port %d\n", s, maskIP(a.ip), a.port)
		ok = append(ok, a)
	}
	fmt.Println()
	switch {
	case len(ok) == 0:
		fmt.Println("RESULT: UDP BLOCKED — no STUN server answered. This network blocks outgoing UDP;")
		fmt.Println("        direct upload from another network cannot work here.")
		return 1
	case len(ok) == 1:
		fmt.Println("RESULT: UNKNOWN — only one STUN server answered; cannot compare.")
		return 1
	}
	answered := map[string]bool{}
	for _, a := range ok {
		answered[a.server] = true
	}
	if answered["stun.l.google.com:3478"] && !answered["stun.l.google.com:19302"] && !answered["stun1.l.google.com:19302"] {
		fmt.Println("RESULT: FIREWALL — outgoing UDP is allowed only to some ports (the same Google server answers")
		fmt.Println("        on port 3478 but not on 19302). Hole punching must send UDP to the other side's random")
		fmt.Println("        port, which this firewall drops. Direct upload from another network cannot work here:")
		fmt.Println("        connect the display to a different network (home/shop broadband or a phone hotspot).")
		return 1
	}
	ports, ips := map[int]bool{}, map[string]bool{}
	for _, a := range ok {
		ports[a.port] = true
		ips[a.ip.String()] = true
	}
	if len(ips) > 1 {
		fmt.Printf("RESULT: HARD NAT (several public IPs: %d) — the network spreads traffic over many\n", len(ips))
		fmt.Println("        addresses. Hole punching will usually FAIL. Use another network for the display.")
		return 1
	}
	if len(ports) > 1 {
		var ps []string
		for _, a := range ok {
			ps = append(ps, fmt.Sprint(a.port))
		}
		fmt.Printf("RESULT: SYMMETRIC NAT (public port changes per server: %s).\n", strings.Join(ps, ", "))
		fmt.Println("        Hole punching works ONLY if the other side has an easy NAT; it fails")
		fmt.Println("        against mobile data / another symmetric NAT. Use another network for the display.")
		return 1
	}
	pres := ""
	if ok[0].port == local {
		pres = ", port preserved"
	}
	fmt.Printf("RESULT: GOOD (endpoint-independent mapping: same public port %d for every server%s).\n", ok[0].port, pres)
	fmt.Println("        Hole punching should work from this network.")
	return 0
}

// iceGatherReport gathers candidates exactly like a real upload session does and prints them
// (type, network, masked address, port), so a field report shows what the browser would be offered.
func iceGatherReport() {
	se := webrtc.SettingEngine{}
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeQueryOnly)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	var urls []string
	for _, s := range natCheckServers[:3] {
		urls = append(urls, "stun:"+s)
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: []webrtc.ICEServer{{URLs: urls}}})
	if err != nil {
		fmt.Println("ICE gather: cannot start:", err)
		return
	}
	defer pc.Close()
	if _, err = pc.CreateDataChannel("probe", nil); err != nil {
		return
	}
	off, _ := pc.CreateOffer(nil)
	done := webrtc.GatheringCompletePromise(pc)
	_ = pc.SetLocalDescription(off)
	select {
	case <-done:
	case <-time.After(gatherTimeout):
	}
	fmt.Println("\nCandidates a real session offers (same settings as the upload service):")
	for _, l := range strings.Split(pc.LocalDescription().SDP, "\n") {
		l = strings.TrimSpace(l)
		if !strings.HasPrefix(l, "a=candidate:") {
			continue
		}
		f := strings.Fields(l)
		if len(f) < 8 {
			continue
		}
		ip := net.ParseIP(f[4])
		addr := f[4]
		if ip != nil {
			addr = maskIP(ip)
			if ip.To4() == nil {
				addr = "ipv6"
				if ip.IsLinkLocalUnicast() {
					addr = "ipv6-link-local"
				} else if ip.IsGlobalUnicast() && !ip.IsPrivate() {
					addr = "ipv6-global"
				}
			} else if ip.IsPrivate() {
				addr = f[4] // LAN address: fine to show
			}
		}
		fmt.Printf("  %-6s %-4s %-18s port %s\n", f[7], f[2], addr, f[5])
	}
}

func runNatCheck() {
	code := natCheck()
	iceGatherReport()
	os.Exit(code)
}
