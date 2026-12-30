package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/dtls/v3"
	"github.com/pion/logging"
	"github.com/pion/sctp"
	"github.com/pion/stun/v3"

	"marimo/voip-core/protocol"
)

type mockRelayServer struct {
	udp         *net.UDPConn
	port        int
	fingerprint string
	icePwd      string

	mu            sync.Mutex
	seenUsernames []string
	seenAllocates [][]byte
	seenRTP       [][]byte
	dtlsPackets   chan []byte
	peerAddr      *net.UDPAddr
	closed        chan struct{}
	closeOnce     sync.Once
}

func startMockRelayServer(t *testing.T, icePwd string) *mockRelayServer {
	t.Helper()
	cert, err := generateEphemeralClientCert()
	if err != nil {
		t.Fatalf("cert gen: %v", err)
	}
	sum := sha256.Sum256(cert.Certificate[0])
	parts := make([]string, 32)
	for i, b := range sum {
		parts[i] = fmt.Sprintf("%02X", b)
	}
	fp := strings.Join(parts, ":")

	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatalf("ListenUDP: %v", err)
	}
	srv := &mockRelayServer{
		udp:         udp,
		port:        udp.LocalAddr().(*net.UDPAddr).Port,
		fingerprint: fp,
		icePwd:      icePwd,
		dtlsPackets: make(chan []byte, 256),
		closed:      make(chan struct{}),
	}

	go srv.serve(cert)
	t.Cleanup(srv.Close)
	return srv
}

func (s *mockRelayServer) Close() {
	s.closeOnce.Do(func() {
		close(s.closed)
		_ = s.udp.Close()
	})
}

func (s *mockRelayServer) serve(cert tls.Certificate) {
	dtlsStarted := false
	buf := make([]byte, 4096)
	for {
		n, rAddr, err := s.udp.ReadFromUDP(buf)
		if err != nil {
			return
		}
		if n <= 0 {
			continue
		}
		first := buf[0]
		if first >= 20 && first <= 63 {
			pkt := make([]byte, n)
			copy(pkt, buf[:n])
			s.mu.Lock()
			s.peerAddr = rAddr
			if !dtlsStarted {
				dtlsStarted = true
				go s.runDTLSAndSCTP(cert, rAddr)
			}
			s.mu.Unlock()
			select {
			case s.dtlsPackets <- pkt:
			case <-s.closed:
				return
			}
			continue
		}
		if first < 20 {
			var msg stun.Message
			msg.Raw = append([]byte(nil), buf[:n]...)
			if decErr := msg.Decode(); decErr == nil && msg.Type == stun.BindingRequest {
				var uname stun.Username
				if err := uname.GetFrom(&msg); err == nil {
					s.mu.Lock()
					s.seenUsernames = append(s.seenUsernames, uname.String())
					s.mu.Unlock()
				}
				if err := stun.NewShortTermIntegrity(s.icePwd).Check(&msg); err == nil {
					if resp, rErr := buildICEBindingSuccess(msg.TransactionID, rAddr, s.icePwd); rErr == nil {
						_, _ = s.udp.WriteToUDP(resp, rAddr)
					}
				}
			}
			continue
		}
	}
}

type mockServerPacketConn struct {
	srv *mockRelayServer
}

func (c *mockServerPacketConn) ReadFrom(p []byte) (int, net.Addr, error) {
	select {
	case pkt := <-c.srv.dtlsPackets:
		n := copy(p, pkt)
		c.srv.mu.Lock()
		pa := c.srv.peerAddr
		c.srv.mu.Unlock()
		return n, pa, nil
	case <-c.srv.closed:
		return 0, nil, net.ErrClosed
	}
}

func (c *mockServerPacketConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	ua, ok := addr.(*net.UDPAddr)
	if !ok || ua == nil {
		c.srv.mu.Lock()
		ua = c.srv.peerAddr
		c.srv.mu.Unlock()
	}
	return c.srv.udp.WriteToUDP(p, ua)
}

func (c *mockServerPacketConn) Close() error                       { return nil }
func (c *mockServerPacketConn) LocalAddr() net.Addr                { return c.srv.udp.LocalAddr() }
func (c *mockServerPacketConn) SetDeadline(t time.Time) error      { return nil }
func (c *mockServerPacketConn) SetReadDeadline(t time.Time) error  { return nil }
func (c *mockServerPacketConn) SetWriteDeadline(t time.Time) error { return nil }

func (s *mockRelayServer) runDTLSAndSCTP(cert tls.Certificate, rAddr *net.UDPAddr) {
	pConn := &mockServerPacketConn{srv: s}
	dtlsConn, err := dtls.ServerWithOptions(
		pConn,
		rAddr,
		dtls.WithCertificates(cert),
		dtls.WithClientAuth(dtls.NoClientCert),
	)
	if err != nil {
		return
	}
	defer dtlsConn.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	err = dtlsConn.HandshakeContext(ctx)
	cancel()
	if err != nil {
		return
	}

	assoc, err := sctp.ServerWithOptions(
		sctp.WithNetConn(dtlsConn),
		sctp.WithMaxReceiveBufferSize(1024*1024),
		sctp.WithLoggerFactory(logging.NewDefaultLoggerFactory()),
	)
	if err != nil {
		return
	}
	defer assoc.Close()

	stream, err := assoc.AcceptStream()
	if err != nil {
		return
	}
	defer stream.Close()

	buf := make([]byte, 65536)
	for {
		n, ppi, err := stream.ReadSCTP(buf)
		if err != nil {
			return
		}
		pkt := append([]byte(nil), buf[:n]...)
		if protocol.IsCompleteStunPacket(pkt) {
			msgType, _ := protocol.GetStunMessageType(pkt)
			if msgType == protocol.STUNMsgAllocateRequest {
				s.mu.Lock()
				s.seenAllocates = append(s.seenAllocates, pkt)
				s.mu.Unlock()

				resp := make([]byte, 20)
				binary.BigEndian.PutUint16(resp[0:2], protocol.STUNMsgAllocateSuccess)
				binary.BigEndian.PutUint16(resp[2:4], 0)
				binary.BigEndian.PutUint32(resp[4:8], protocol.STUNMagic)
				copy(resp[8:20], pkt[8:20])
				_, _ = stream.WriteSCTP(resp, ppi)
			} else if msgType == protocol.STUNMsgWhatsAppPing {
				resp := make([]byte, 20)
				binary.BigEndian.PutUint16(resp[0:2], protocol.STUNMsgWhatsAppPong)
				binary.BigEndian.PutUint16(resp[2:4], 0)
				binary.BigEndian.PutUint32(resp[4:8], protocol.STUNMagic)
				copy(resp[8:20], pkt[8:20])
				_, _ = stream.WriteSCTP(resp, ppi)
			}
			continue
		}
		if len(pkt) >= 16 && pkt[0] == 0x90 {
			s.mu.Lock()
			s.seenRTP = append(s.seenRTP, pkt)
			s.mu.Unlock()
		}
	}
}

func TestRelayDualPortRace260CharUfragAndMakeBeforeBreak(t *testing.T) {
	integrityKey := []byte("0123456789abcdef0123456789abcdef")
	token195 := bytes.Repeat([]byte{0x7b}, 195) // 260 chars in base64 (>255 byte libjuice limit)
	expectedRemoteUfrag := base64.StdEncoding.EncodeToString(token195)
	if len(expectedRemoteUfrag) != 260 {
		t.Fatalf("expected 260-char ufrag, got %d", len(expectedRemoteUfrag))
	}

	srv1 := startMockRelayServer(t, string(integrityKey))
	srv2 := startMockRelayServer(t, string(integrityKey))

	// Find a closed UDP port to test dual-endpoint racing (closed port loses, srv1 wins).
	closedProbe, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatalf("probe listen: %v", err)
	}
	closedPort := closedProbe.LocalAddr().(*net.UDPAddr).Port
	_ = closedProbe.Close()

	callID := "00112233445566778899aabbccddeeff"
	selfLid := "116055066296502:13@lid"
	plan := protocol.DeriveLocalStreamPlan(callID, selfLid)
	epoch := bytes.Repeat([]byte{0x55}, 32)
	keys, err := protocol.DeriveE2ESRTPKeys(epoch, selfLid)
	if err != nil {
		t.Fatalf("derive keys: %v", err)
	}

	pids := make([]int, 32)
	for i := range pids {
		pids[i] = i
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Connect primary slot (racing closedPort vs srv1.port with 260-char ufrag).
	slot1, err := DialAndAllocate(ctx, ConnectConfig{
		Slot: "primary",
		TxID: 1,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: closedPort, RelayToken: token195, AuthToken: token195},
			{IP: "127.0.0.1", Port: srv1.port, RelayToken: token195, AuthToken: token195},
		},
		IntegrityKey:      integrityKey,
		ParticipantPIDs:   pids,
		StreamPlan:        plan,
		PinnedFingerprint: srv1.fingerprint,
	}, EventCallbacks{})
	if err != nil {
		t.Fatalf("DialAndAllocate slot1 failed: %v", err)
	}
	defer slot1.Close("test_done")

	// Verify 260-char remoteUfrag arrived untruncated at srv1.
	srv1.mu.Lock()
	usernames := append([]string(nil), srv1.seenUsernames...)
	allocs1 := len(srv1.seenAllocates)
	srv1.mu.Unlock()
	if len(usernames) == 0 || !strings.HasPrefix(usernames[0], expectedRemoteUfrag+":") {
		t.Fatalf("expected untruncated 260-char ufrag prefix, got %v", usernames)
	}
	if allocs1 == 0 {
		t.Fatal("expected STUN Allocate received by relay #1")
	}

	// Send 5 protected Opus RTP frames on primary slot1.
	for i := 0; i < 5; i++ {
		rtpPkt, err := protocol.ProtectAudioRTPPacket(
			keys, plan.AudioSSRC, uint16(i+1), uint32(i*960), 0, []byte{0xf8, byte(i)}, 120, 4, false,
		)
		if err != nil {
			t.Fatalf("protect rtp: %v", err)
		}
		if err := slot1.SendRTP(rtpPkt); err != nil {
			t.Fatalf("SendRTP slot1 #%d failed: %v", i, err)
		}
	}

	// Dial standby slot2 (Make-Before-Break to relay #2) while slot1 remains active.
	slot2, err := DialAndAllocate(ctx, ConnectConfig{
		Slot: "standby",
		TxID: 2,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: srv2.port, RelayToken: token195, AuthToken: token195},
		},
		IntegrityKey:      integrityKey,
		ParticipantPIDs:   pids,
		StreamPlan:        plan,
		PinnedFingerprint: srv2.fingerprint,
	}, EventCallbacks{})
	if err != nil {
		t.Fatalf("DialAndAllocate slot2 failed: %v", err)
	}
	defer slot2.Close("test_done")

	// Send 5 more RTP frames on slot2 and close slot1.
	for i := 5; i < 10; i++ {
		rtpPkt, err := protocol.ProtectAudioRTPPacket(
			keys, plan.AudioSSRC, uint16(i+1), uint32(i*960), 0, []byte{0xf8, byte(i)}, 120, 4, false,
		)
		if err != nil {
			t.Fatalf("protect rtp: %v", err)
		}
		if err := slot2.SendRTP(rtpPkt); err != nil {
			t.Fatalf("SendRTP slot2 #%d failed: %v", i, err)
		}
	}
	slot1.Close("switched")

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		srv1.mu.Lock()
		n1 := len(srv1.seenRTP)
		srv1.mu.Unlock()
		srv2.mu.Lock()
		n2 := len(srv2.seenRTP)
		srv2.mu.Unlock()
		if n1 == 5 && n2 == 5 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	srv1.mu.Lock()
	n1 := len(srv1.seenRTP)
	srv1.mu.Unlock()
	srv2.mu.Lock()
	n2 := len(srv2.seenRTP)
	srv2.mu.Unlock()
	if n1 != 5 || n2 != 5 {
		t.Fatalf("expected 5 RTP packets on relay1 and 5 on relay2, got relay1=%d relay2=%d", n1, n2)
	}
}

func TestRelayFingerprintMismatchRejected(t *testing.T) {
	integrityKey := []byte("0123456789abcdef0123456789abcdef")
	token195 := bytes.Repeat([]byte{0x33}, 195)
	srv := startMockRelayServer(t, string(integrityKey))
	plan := protocol.DeriveLocalStreamPlan("0011223344556677", "116055066296502:13@lid")

	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()

	// Explicit WhatsApp pin does not match mock server's ephemeral cert -> must fail without Raw UDP fallback!
	_, err := DialAndAllocate(ctx, ConnectConfig{
		Slot: "primary",
		TxID: 1,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: srv.port, RelayToken: token195, AuthToken: token195},
		},
		IntegrityKey:      integrityKey,
		StreamPlan:        plan,
		PinnedFingerprint: WhatsAppRelayFingerprint,
	}, EventCallbacks{})
	if err == nil {
		t.Fatal("expected DTLS fingerprint mismatch error, got nil")
	}
}

func TestRelayDefaultAllowsRotatedCertAndEmitsAnsweredAndPong(t *testing.T) {
	integrityKey := []byte("0123456789abcdef0123456789abcdef")
	token195 := bytes.Repeat([]byte{0x44}, 195)
	srv := startMockRelayServer(t, string(integrityKey))
	plan := protocol.DeriveLocalStreamPlan("0011223344556677", "116055066296502:13@lid")

	answeredCh := make(chan string, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	// Empty PinnedFingerprint must accept rotated/ephemeral relay cert.
	st, err := DialAndAllocate(ctx, ConnectConfig{
		Slot: "primary",
		TxID: 9,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: srv.port, RelayName: "sgp1", RelayToken: token195, AuthToken: token195},
		},
		IntegrityKey: integrityKey,
		StreamPlan:   plan,
	}, EventCallbacks{
		OnAnswered: func(_ string, _ int, relayName, _ string, _ int, _ int64) {
			select {
			case answeredCh <- relayName:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("expected default insecure_skip_verify dial to succeed, got: %v", err)
	}
	defer st.Close("test_done")

	select {
	case gotName := <-answeredCh:
		if gotName != "sgp1" {
			t.Fatalf("unexpected relayName in OnAnswered: %q", gotName)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected OnAnswered callback")
	}

	// Verify 0x09 wrapped inbound RTP packet increments inbound media count.
	warpPkt := []byte{
		0x09, 0x02, 0x33, 0x6e, 0x01, 0x00, 0x01, 0x88,
		0x90, 0x78, 0x00, 0x01, 0x00, 0x00, 0x03, 0xc0, 0x11, 0x22, 0x33, 0x44,
	}
	st.handleInboundPacket(warpPkt)
	if st.InboundMediaCount() != 1 {
		t.Fatalf("expected InboundMediaCount=1 after 0x09 RTP, got %d", st.InboundMediaCount())
	}
	if !st.IsHealthy() {
		t.Fatal("expected slot to report healthy after allocate + inbound media")
	}
}

func TestRelayRawUDPFallback(t *testing.T) {
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatalf("ListenUDP: %v", err)
	}
	defer udp.Close()

	rtpSeen := make(chan []byte, 4)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, rAddr, rErr := udp.ReadFromUDP(buf)
			if rErr != nil {
				return
			}
			pkt := append([]byte(nil), buf[:n]...)
			if protocol.IsCompleteStunPacket(pkt) {
				msgType, _ := protocol.GetStunMessageType(pkt)
				if msgType == protocol.STUNMsgAllocateRequest {
					resp := make([]byte, 20)
					binary.BigEndian.PutUint16(resp[0:2], protocol.STUNMsgAllocateSuccess)
					binary.BigEndian.PutUint32(resp[4:8], protocol.STUNMagic)
					copy(resp[8:20], pkt[8:20])
					_, _ = udp.WriteToUDP(resp, rAddr)
				} else if msgType == protocol.STUNMsgWhatsAppPing {
					resp := make([]byte, 20)
					binary.BigEndian.PutUint16(resp[0:2], protocol.STUNMsgWhatsAppPong)
					binary.BigEndian.PutUint32(resp[4:8], protocol.STUNMagic)
					copy(resp[8:20], pkt[8:20])
					_, _ = udp.WriteToUDP(resp, rAddr)
				}
				continue
			}
			if len(pkt) >= 16 && pkt[0] == 0x90 {
				select {
				case rtpSeen <- pkt:
				default:
				}
			}
		}
	}()

	rawPort := udp.LocalAddr().(*net.UDPAddr).Port
	integrityKey := []byte("0123456789abcdef0123456789abcdef")
	token195 := bytes.Repeat([]byte{0x66}, 195)
	plan := protocol.DeriveLocalStreamPlan("0011223344556677", "116055066296502:13@lid")
	keys, err := protocol.DeriveE2ESRTPKeys(bytes.Repeat([]byte{0x22}, 32), "116055066296502:13@lid")
	if err != nil {
		t.Fatalf("derive keys: %v", err)
	}

	// Test 1: PreferRawUDP = true
	ctx1, cancel1 := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel1()
	st1, err := DialAndAllocate(ctx1, ConnectConfig{
		Slot:         "primary",
		TxID:         1,
		PreferRawUDP: true,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: rawPort, RelayName: "raw1", RelayToken: token195, AuthToken: token195},
		},
		IntegrityKey: integrityKey,
		StreamPlan:   plan,
	}, EventCallbacks{})
	if err != nil {
		t.Fatalf("PreferRawUDP dial failed: %v", err)
	}
	rtpPkt, err := protocol.ProtectAudioRTPPacket(keys, plan.AudioSSRC, 1, 0, 0, []byte{0xf8, 0xaa}, 120, 4, false)
	if err != nil {
		t.Fatalf("protect rtp: %v", err)
	}
	if err := st1.SendRTP(rtpPkt); err != nil {
		t.Fatalf("SendRTP raw1 failed: %v", err)
	}
	select {
	case <-rtpSeen:
	case <-time.After(2 * time.Second):
		t.Fatal("expected RTP packet over Raw UDP (PreferRawUDP)")
	}
	st1.Close("done")

	// Test 2: Automatic fallback when server only speaks Raw UDP (no ICE 0x0101 / DTLS)
	ctx2, cancel2 := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel2()
	st2, err := DialAndAllocate(ctx2, ConnectConfig{
		Slot: "primary",
		TxID: 2,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: rawPort, RelayName: "raw2", RelayToken: token195, AuthToken: token195},
		},
		IntegrityKey: integrityKey,
		StreamPlan:   plan,
	}, EventCallbacks{})
	if err != nil {
		t.Fatalf("automatic Raw UDP fallback failed: %v", err)
	}
	if err := st2.SendRTP(rtpPkt); err != nil {
		t.Fatalf("SendRTP raw2 failed: %v", err)
	}
	select {
	case <-rtpSeen:
	case <-time.After(2 * time.Second):
		t.Fatal("expected RTP packet over automatic Raw UDP fallback")
	}
	st2.Close("done")
}

func TestRelay3480GracePreference(t *testing.T) {
	cands := expandRaceCandidates([]EndpointSpec{
		{IP: "157.240.226.10", Port: 3478},
		{IP: "157.240.226.11", Port: 443},
		{IP: "157.240.226.12", Port: 3480},
	})
	has := func(ip string, port int) bool {
		for _, c := range cands {
			if c.ep.IP == ip && c.port == port {
				return true
			}
		}
		return false
	}
	if len(cands) != 5 {
		t.Fatalf("expected 5 deduplicated candidates (3478+3480, 443+3480, 3480), got %d", len(cands))
	}
	if !has("157.240.226.10", 3478) || !has("157.240.226.10", 3480) ||
		!has("157.240.226.11", 443) || !has("157.240.226.11", 3480) ||
		!has("157.240.226.12", 3480) {
		t.Fatalf("missing expected 3480 candidates: %+v", cands)
	}
}

func TestDirectDTLSWithoutICEBindingResponse(t *testing.T) {
	integrityKey := []byte("0123456789abcdef0123456789abcdef")
	token195 := bytes.Repeat([]byte{0x44}, 195)

	cert, err := generateEphemeralClientCert()
	if err != nil {
		t.Fatalf("cert gen: %v", err)
	}
	sum := sha256.Sum256(cert.Certificate[0])
	parts := make([]string, 32)
	for i, b := range sum {
		parts[i] = fmt.Sprintf("%02X", b)
	}
	fp := strings.Join(parts, ":")

	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatalf("ListenUDP: %v", err)
	}
	srv := &mockRelayServer{
		udp:         udp,
		port:        udp.LocalAddr().(*net.UDPAddr).Port,
		fingerprint: fp,
		icePwd:      string(integrityKey),
		dtlsPackets: make(chan []byte, 256),
		closed:      make(chan struct{}),
	}
	t.Cleanup(srv.Close)

	// Explicitly ignore all STUN Binding Requests (first < 20): zero 0x0101 replies.
	go func() {
		dtlsStarted := false
		buf := make([]byte, 4096)
		for {
			n, rAddr, rErr := srv.udp.ReadFromUDP(buf)
			if rErr != nil {
				return
			}
			if n <= 0 {
				continue
			}
			first := buf[0]
			if first < 20 {
				continue
			}
			if first >= 20 && first <= 63 {
				pkt := make([]byte, n)
				copy(pkt, buf[:n])
				srv.mu.Lock()
				srv.peerAddr = rAddr
				if !dtlsStarted {
					dtlsStarted = true
					go srv.runDTLSAndSCTP(cert, rAddr)
				}
				srv.mu.Unlock()
				select {
				case srv.dtlsPackets <- pkt:
				case <-srv.closed:
					return
				}
			}
		}
	}()

	callID := "00112233445566778899aabbccddeeff"
	selfLid := "116055066296502:13@lid"
	plan := protocol.DeriveLocalStreamPlan(callID, selfLid)

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	// Intentionally omit AuthToken so it mirrors <group_update> without <auth_token>.
	st, err := DialAndAllocate(ctx, ConnectConfig{
		Slot: "standby",
		TxID: 7,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: srv.port, RelayToken: token195},
		},
		IntegrityKey:      integrityKey,
		StreamPlan:        plan,
		PinnedFingerprint: srv.fingerprint,
	}, EventCallbacks{})
	if err != nil {
		t.Fatalf("Direct DTLS/SCTP without ICE 0x0101 failed: %v", err)
	}
	defer st.Close("test_done")

	if got := st.TransportMode(); got != "sctp" {
		t.Fatalf("expected transport mode sctp, got %q", got)
	}

	srv.mu.Lock()
	var allocPkt []byte
	if len(srv.seenAllocates) > 0 {
		allocPkt = append([]byte(nil), srv.seenAllocates[0]...)
	}
	srv.mu.Unlock()
	if len(allocPkt) < 20 {
		t.Fatal("expected STUN Allocate packet received over DTLS/SCTP")
	}

	// Verify AttrWasmRelayEndpoint (0x0016) encodes the advertised srv.port.
	expectedXor, err := protocol.EncodeXorRelayEndpoint("127.0.0.1", srv.port)
	if err != nil {
		t.Fatalf("EncodeXorRelayEndpoint: %v", err)
	}
	bodyLen := int(binary.BigEndian.Uint16(allocPkt[2:4]))
	foundEp := false
	for off := 20; off+4 <= 20+bodyLen; {
		attrType := binary.BigEndian.Uint16(allocPkt[off : off+2])
		attrLen := int(binary.BigEndian.Uint16(allocPkt[off+2 : off+4]))
		off += 4
		if off+attrLen > 20+bodyLen {
			break
		}
		if attrType == protocol.AttrWasmRelayEndpoint && attrLen == 8 {
			foundEp = bytes.Equal(allocPkt[off+2:off+8], expectedXor)
			if !foundEp {
				t.Fatalf("AttrWasmRelayEndpoint mismatch: got %x want %x", allocPkt[off+2:off+8], expectedXor)
			}
			break
		}
		off += attrLen + ((4 - (attrLen % 4)) % 4)
	}
	if !foundEp {
		t.Fatal("AttrWasmRelayEndpoint (0x0016) not found in STUN Allocate")
	}
}

func TestRefreshAllocateMintsNewTransactionIDForMultiUser(t *testing.T) {
	integrityKey := []byte("0123456789abcdef0123456789abcdef")
	token := bytes.Repeat([]byte{0x3c}, 64)
	srv := startMockRelayServer(t, string(integrityKey))

	plan := protocol.DeriveLocalStreamPlan("00112233445566778899aabbccddeeff", "116055066296502:13@lid")
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	st, err := DialAndAllocate(ctx, ConnectConfig{
		Slot: "primary",
		TxID: 1,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: srv.port, RelayToken: token},
		},
		IntegrityKey:      integrityKey,
		ParticipantPIDs:   []int{1},
		StreamPlan:        plan,
		PinnedFingerprint: srv.fingerprint,
	}, EventCallbacks{})
	if err != nil {
		t.Fatalf("DialAndAllocate failed: %v", err)
	}
	defer st.Close("test_done")

	srv.mu.Lock()
	if len(srv.seenAllocates) == 0 {
		srv.mu.Unlock()
		t.Fatal("expected initial STUN Allocate")
	}
	firstTx := append([]byte(nil), srv.seenAllocates[0][8:20]...)
	prevCount := len(srv.seenAllocates)
	srv.mu.Unlock()

	// Add User 2 & User 3 PIDs -> must emit a fresh STUN Allocate with a new 12-byte TransactionID and 0x4025/0x4021.
	st.RefreshAllocate([]int{1, 2, 3})

	var refreshed []byte
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		srv.mu.Lock()
		for i := prevCount; i < len(srv.seenAllocates); i++ {
			cand := srv.seenAllocates[i]
			if len(cand) >= 20 && !bytes.Equal(cand[8:20], firstTx) {
				refreshed = append([]byte(nil), cand...)
				break
			}
		}
		srv.mu.Unlock()
		if len(refreshed) > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if len(refreshed) == 0 {
		t.Fatal("expected RefreshAllocate([1,2,3]) to emit STUN Allocate with a new TransactionID")
	}

	// Verify 0x4025 (SenderSubscriptionsV2) and 0x4021 (ReceiverSubscriptions) are present.
	bodyLen := int(binary.BigEndian.Uint16(refreshed[2:4]))
	has4025 := false
	has4021 := false
	for off := 20; off+4 <= 20+bodyLen; {
		at := binary.BigEndian.Uint16(refreshed[off : off+2])
		al := int(binary.BigEndian.Uint16(refreshed[off+2 : off+4]))
		off += 4
		if off+al > 20+bodyLen {
			break
		}
		if at == protocol.AttrSenderSubscriptionsV2 && al > 0 {
			has4025 = true
		}
		if at == protocol.AttrReceiverSubscriptions && al > 0 {
			has4021 = true
		}
		off += al + ((4 - (al % 4)) % 4)
	}
	if !has4025 || !has4021 {
		t.Fatalf("expected 0x4025=%v and 0x4021=%v in refreshed multi-user STUN Allocate", has4025, has4021)
	}
}

func TestRelayRawUDPRaceWinnerStaysAlive(t *testing.T) {
	// Closed endpoint + live Raw UDP endpoint: winner must stay healthy after raceCancel().
	closedProbe, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatalf("ListenUDP closedProbe: %v", err)
	}
	closedPort := closedProbe.LocalAddr().(*net.UDPAddr).Port
	_ = closedProbe.Close()

	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatalf("ListenUDP live: %v", err)
	}
	defer udp.Close()

	rtpSeen := make(chan []byte, 4)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, rAddr, rErr := udp.ReadFromUDP(buf)
			if rErr != nil {
				return
			}
			pkt := append([]byte(nil), buf[:n]...)
			if protocol.IsCompleteStunPacket(pkt) {
				msgType, _ := protocol.GetStunMessageType(pkt)
				if msgType == protocol.STUNMsgAllocateRequest {
					resp := make([]byte, 20)
					binary.BigEndian.PutUint16(resp[0:2], protocol.STUNMsgAllocateSuccess)
					binary.BigEndian.PutUint32(resp[4:8], protocol.STUNMagic)
					copy(resp[8:20], pkt[8:20])
					_, _ = udp.WriteToUDP(resp, rAddr)
				}
				continue
			}
			if len(pkt) >= 16 && pkt[0] == 0x90 {
				select {
				case rtpSeen <- pkt:
				default:
				}
			}
		}
	}()

	livePort := udp.LocalAddr().(*net.UDPAddr).Port
	integrityKey := []byte("0123456789abcdef0123456789abcdef")
	token := bytes.Repeat([]byte{0x77}, 64)
	plan := protocol.DeriveLocalStreamPlan("0011223344556677", "116055066296502:13@lid")
	keys, err := protocol.DeriveE2ESRTPKeys(bytes.Repeat([]byte{0x33}, 32), "116055066296502:13@lid")
	if err != nil {
		t.Fatalf("derive keys: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	st, err := DialAndAllocate(ctx, ConnectConfig{
		Slot:         "standby",
		TxID:         5,
		PreferRawUDP: true,
		Endpoints: []EndpointSpec{
			{IP: "127.0.0.1", Port: closedPort, RelayName: "dead", RelayToken: token},
			{IP: "127.0.0.1", Port: livePort, RelayName: "live", RelayToken: token},
		},
		IntegrityKey: integrityKey,
		StreamPlan:   plan,
	}, EventCallbacks{})
	if err != nil {
		t.Fatalf("Raw UDP race failed: %v", err)
	}
	defer st.Close("done")

	time.Sleep(80 * time.Millisecond)
	if !st.IsHealthy() {
		t.Fatal("winner slot died after raceCancel()")
	}
	rtpPkt, err := protocol.ProtectAudioRTPPacket(keys, plan.AudioSSRC, 1, 0, 0, []byte{0xfd, 0x03, 0xaa}, 120, 4, true)
	if err != nil {
		t.Fatalf("protect rtp: %v", err)
	}
	if err := st.SendRTP(rtpPkt); err != nil {
		t.Fatalf("SendRTP on winner failed: %v", err)
	}
	select {
	case <-rtpSeen:
	case <-time.After(2 * time.Second):
		t.Fatal("expected RTP packet on Raw UDP race winner")
	}
}

func TestReregisterInPlaceUpdatesTokenAndTxIDWithoutClosingSocket(t *testing.T) {
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatalf("ListenUDP: %v", err)
	}
	defer udp.Close()

	type seenAlloc struct {
		addr string
		txID [12]byte
		pkt  []byte
	}
	allocCh := make(chan seenAlloc, 32)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, rAddr, rErr := udp.ReadFromUDP(buf)
			if rErr != nil {
				return
			}
			pkt := append([]byte(nil), buf[:n]...)
			if protocol.IsCompleteStunPacket(pkt) {
				msgType, _ := protocol.GetStunMessageType(pkt)
				if msgType == protocol.STUNMsgAllocateRequest {
					var tx [12]byte
					copy(tx[:], pkt[8:20])
					select {
					case allocCh <- seenAlloc{addr: rAddr.String(), txID: tx, pkt: pkt}:
					default:
					}
					resp := make([]byte, 20)
					binary.BigEndian.PutUint16(resp[0:2], protocol.STUNMsgAllocateSuccess)
					binary.BigEndian.PutUint32(resp[4:8], protocol.STUNMagic)
					copy(resp[8:20], pkt[8:20])
					_, _ = udp.WriteToUDP(resp, rAddr)
				}
			}
		}
	}()

	port := udp.LocalAddr().(*net.UDPAddr).Port
	tok1 := bytes.Repeat([]byte{0x11}, 48)
	tok2 := bytes.Repeat([]byte{0x22}, 48)
	key1 := []byte("0123456789abcdef0123456789abcdef")
	key2 := []byte("fedcba9876543210fedcba9876543210")
	plan := protocol.DeriveLocalStreamPlan("0011223344556677", "116055066296502:13@lid")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	st, err := DialAndAllocate(ctx, ConnectConfig{
		Slot:            "primary",
		TxID:            1,
		PreferRawUDP:    true,
		Endpoints:       []EndpointSpec{{IP: "127.0.0.1", Port: port, RelayToken: tok1}},
		IntegrityKey:    key1,
		ParticipantPIDs: []int{2},
		StreamPlan:      plan,
	}, EventCallbacks{})
	if err != nil {
		t.Fatalf("DialAndAllocate failed: %v", err)
	}
	defer st.Close("done")

	var first seenAlloc
	select {
	case first = <-allocCh:
	case <-time.After(time.Second):
		t.Fatal("missing initial allocate")
	}

	if ok := st.ReregisterInPlace(tok2, key2, []int{2, 5}); !ok {
		t.Fatal("ReregisterInPlace returned false")
	}

	deadline := time.After(2 * time.Second)
	for {
		select {
		case got := <-allocCh:
			if bytes.Contains(got.pkt, tok2) {
				if got.addr != first.addr {
					t.Fatalf("expected same UDP 5-tuple %s, got %s", first.addr, got.addr)
				}
				if got.txID == first.txID {
					t.Fatal("expected fresh STUN TransactionID after ReregisterInPlace")
				}
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for in-place re-registered Allocate with updated token")
		}
	}
}
