package relay

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/dtls/v3"
	"github.com/pion/logging"
	"github.com/pion/sctp"
	"github.com/pion/stun/v3"

	"marimo/voip-core/protocol"
)

const (
	// Pinned WhatsApp Relay DTLS server certificate SHA-256 fingerprint.
	WhatsAppRelayFingerprint = "F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68"

	iceRaceTimeout           = 4500 * time.Millisecond
	iceRetryInterval         = 100 * time.Millisecond
	webClientPortGrace       = 450 * time.Millisecond
	dtlsTimeout              = 6000 * time.Millisecond
	sctpTimeout              = 5000 * time.Millisecond
	allocateTimeout          = 6000 * time.Millisecond
	allocRefreshInterval     = 5000 * time.Millisecond
	pingInterval             = 1000 * time.Millisecond
	iceConsentInterval       = 5000 * time.Millisecond
	unresponsiveReallocAfter = 4500 * time.Millisecond
	unresponsiveCloseAfter   = 12000 * time.Millisecond
)

var allocateBurstDelays = []time.Duration{
	50 * time.Millisecond,
	150 * time.Millisecond,
	500 * time.Millisecond,
	3000 * time.Millisecond,
}

// EndpointSpec describes one candidate <te2> endpoint and its relay/auth tokens.
type EndpointSpec struct {
	IP         string
	Port       int
	IsIPv6     bool
	RelayName  string
	RelayToken []byte
	AuthToken  []byte
}

// ConnectConfig specifies parameters needed to connect a relay transport slot.
type ConnectConfig struct {
	Slot              string
	TxID              int
	Endpoints         []EndpointSpec
	IntegrityKey      []byte
	ICEPwd            string
	SelfPID           int
	ParticipantPIDs   []int
	StreamPlan        protocol.LocalStreamPlan
	PinnedFingerprint string
	PreferRawUDP      bool
}

// RelayError captures a structured STUN/relay failure code and reason.
type RelayError struct {
	Code   int
	Reason string
}

func (e *RelayError) Error() string {
	if e.Code > 0 {
		return fmt.Sprintf("relay error %d: %s", e.Code, e.Reason)
	}
	return e.Reason
}

// EventCallbacks delivers asynchronous relay lifecycle events to the sidecar controller.
type EventCallbacks struct {
	OnAllocated func(slot string, txID int, ip string, port int, rttMs int64)
	OnAnswered  func(slot string, txID int, relayName, ip string, port int, rttMs int64)
	OnPeerMedia func(slot string)
	OnClosed    func(slot string, reason string)
}

// SlotTransport manages a single ICE-Lite -> DTLS -> SCTP -> STUN Allocate (or Raw UDP) transport slot.
type SlotTransport struct {
	slot string
	txID int
	cfg  ConnectConfig
	cbs  EventCallbacks

	ctx    context.Context
	cancel context.CancelFunc

	mu               sync.Mutex
	closed           bool
	allocated        bool
	isRawUDP         bool
	participantPIDs  []int
	winnerConn       *net.UDPConn
	rawUDP           *net.UDPConn
	winnerAddr       *net.UDPAddr
	winnerEndpoint   EndpointSpec
	winnerPort       int
	dialRttMs        int64
	dialStartedAt    time.Time
	allocTxID        [12]byte
	answeredOnce     sync.Once
	lastPongAt       atomic.Int64
	lastPeerMediaAt  atomic.Int64
	inboundMedia     atomic.Uint64
	reallocTriggered atomic.Bool
	muxConn          *muxPacketConn
	dtlsConn         *dtls.Conn
	sctpAssoc        *sctp.Association
	dataStream       *sctp.Stream
	allocatedCh      chan struct{}
	allocateSignalCh chan struct{}
	lastAllocErrCode atomic.Int32
	lastAllocErrMsg  atomic.Value
	localUfrag       string
	localIcePwd      string
	remoteUfrag      string
	icePwd           string
	wg               sync.WaitGroup
}

func randomAlphaNum(n int) string {
	const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	raw := make([]byte, n)
	_, _ = rand.Read(raw)
	out := make([]byte, n)
	for i, b := range raw {
		out[i] = chars[int(b)%len(chars)]
	}
	return string(out)
}

func ParseFingerprintHex(fp string) ([]byte, error) {
	cleaned := strings.ReplaceAll(strings.TrimSpace(fp), ":", "")
	cleaned = strings.ReplaceAll(cleaned, " ", "")
	raw, err := hex.DecodeString(cleaned)
	if err != nil || len(raw) != 32 {
		return nil, fmt.Errorf("invalid sha-256 fingerprint: %q", fp)
	}
	return raw, nil
}

func DeriveIcePwd(rawKey []byte, explicitIcePwd string) string {
	if explicitIcePwd != "" {
		return explicitIcePwd
	}
	if len(rawKey) == 0 {
		return ""
	}
	printable := true
	for _, b := range rawKey {
		if b < 0x21 || b > 0x7e {
			printable = false
			break
		}
	}
	if printable {
		return string(rawKey)
	}
	return base64.StdEncoding.EncodeToString(rawKey)
}

func generateEphemeralClientCert() (tls.Certificate, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := x509.Certificate{
		SerialNumber: serial,
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth, x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  priv,
	}, nil
}

type raceCandidate struct {
	ep   EndpointSpec
	port int
}

func expandRaceCandidates(endpoints []EndpointSpec) []raceCandidate {
	var out []raceCandidate
	seen := make(map[string]struct{}, len(endpoints)*2)
	add := func(ep EndpointSpec, port int) {
		key := fmt.Sprintf("%s:%d", ep.IP, port)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, raceCandidate{ep: ep, port: port})
	}
	for _, ep := range endpoints {
		if ep.Port <= 0 {
			continue
		}
		add(ep, ep.Port)
		if ep.Port != 3480 {
			add(ep, 3480)
		}
	}
	return out
}

type rawStunAttr struct {
	t stun.AttrType
	v []byte
}

func (a rawStunAttr) AddTo(m *stun.Message) error {
	m.Add(a.t, a.v)
	return nil
}

func buildICEBindingRequest(username, icePwd string, tieBreaker uint64) ([]byte, error) {
	var prioBuf [4]byte
	binary.BigEndian.PutUint32(prioBuf[:], 0x6e7f1eff)
	var tbBuf [8]byte
	binary.BigEndian.PutUint64(tbBuf[:], tieBreaker)

	msg, err := stun.Build(
		stun.TransactionID,
		stun.BindingRequest,
		stun.NewUsername(username),
		rawStunAttr{t: stun.AttrPriority, v: prioBuf[:]},
		rawStunAttr{t: stun.AttrType(0x802a), v: tbBuf[:]},
		rawStunAttr{t: stun.AttrType(0x0025), v: nil},
		stun.NewShortTermIntegrity(icePwd),
		stun.Fingerprint,
	)
	if err != nil {
		return nil, err
	}
	return append([]byte(nil), msg.Raw...), nil
}

func buildICEBindingSuccess(txID [12]byte, rAddr *net.UDPAddr, icePwd string) ([]byte, error) {
	var xorAddr stun.XORMappedAddress
	if ip4 := rAddr.IP.To4(); ip4 != nil {
		xorAddr.IP = ip4
	} else {
		xorAddr.IP = rAddr.IP
	}
	xorAddr.Port = rAddr.Port

	msg := new(stun.Message)
	msg.Type = stun.BindingSuccess
	msg.TransactionID = txID
	if err := msg.Build(&xorAddr); err != nil {
		return nil, err
	}
	if icePwd != "" {
		if err := stun.NewShortTermIntegrity(icePwd).AddTo(msg); err != nil {
			return nil, err
		}
	}
	if err := stun.Fingerprint.AddTo(msg); err != nil {
		return nil, err
	}
	return append([]byte(nil), msg.Raw...), nil
}

type muxPacketConn struct {
	udp         *net.UDPConn
	remoteAddr  *net.UDPAddr
	connected   bool
	localIcePwd string
	dtlsRxCh    chan []byte
	closedCh    chan struct{}
	closeOnce   sync.Once
	dlMu        sync.Mutex
	dlNotifyCh  chan struct{}
	readDead    atomic.Int64 // unix nano, 0 = none
	lastStunRx  atomic.Int64
}

func writeUDPPacket(udp *net.UDPConn, pkt []byte, rAddr *net.UDPAddr, connected bool) (int, error) {
	if connected {
		return udp.Write(pkt)
	}
	return udp.WriteToUDP(pkt, rAddr)
}

func newMuxPacketConn(udp *net.UDPConn, remoteAddr *net.UDPAddr, localIcePwd string, connected bool) *muxPacketConn {
	m := &muxPacketConn{
		udp:         udp,
		remoteAddr:  remoteAddr,
		connected:   connected,
		localIcePwd: localIcePwd,
		dtlsRxCh:    make(chan []byte, 256),
		closedCh:    make(chan struct{}),
		dlNotifyCh:  make(chan struct{}),
	}
	m.lastStunRx.Store(time.Now().UnixNano())
	go m.readLoop()
	return m
}

func (m *muxPacketConn) readLoop() {
	buf := make([]byte, 4096)
	for {
		var (
			n     int
			rAddr *net.UDPAddr
			err   error
		)
		if m.connected {
			n, err = m.udp.Read(buf)
			rAddr = m.remoteAddr
		} else {
			n, rAddr, err = m.udp.ReadFromUDP(buf)
		}
		if err != nil {
			m.Close()
			return
		}
		if n <= 0 {
			continue
		}
		first := buf[0]
		if first >= 20 && first <= 63 {
			pkt := make([]byte, n)
			copy(pkt, buf[:n])
			select {
			case m.dtlsRxCh <- pkt:
			case <-m.closedCh:
				return
			default:
				// Shed oldest if DTLS queue is saturated.
				select {
				case <-m.dtlsRxCh:
				default:
				}
				select {
				case m.dtlsRxCh <- pkt:
				case <-m.closedCh:
					return
				}
			}
			continue
		}
		if first < 20 {
			// STUN packet: handle ICE consent / incoming Binding requests.
			m.lastStunRx.Store(time.Now().UnixNano())
			var msg stun.Message
			msg.Raw = append([]byte(nil), buf[:n]...)
			if decErr := msg.Decode(); decErr == nil && msg.Type == stun.BindingRequest && rAddr != nil {
				if resp, respErr := buildICEBindingSuccess(msg.TransactionID, rAddr, m.localIcePwd); respErr == nil {
					_, _ = writeUDPPacket(m.udp, resp, rAddr, m.connected)
				}
			}
			continue
		}
	}
}

func (m *muxPacketConn) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		m.dlMu.Lock()
		dlCh := m.dlNotifyCh
		m.dlMu.Unlock()

		dl := m.readDead.Load()
		var timerCh <-chan time.Time
		var timer *time.Timer
		if dl > 0 {
			rem := time.Until(time.Unix(0, dl))
			if rem <= 0 {
				return 0, nil, &net.OpError{Op: "read", Net: "udp", Err: osTimeoutErr{}}
			}
			timer = time.NewTimer(rem)
			timerCh = timer.C
		}

		select {
		case pkt := <-m.dtlsRxCh:
			if timer != nil {
				timer.Stop()
			}
			n := copy(p, pkt)
			return n, m.remoteAddr, nil
		case <-dlCh:
			if timer != nil {
				timer.Stop()
			}
			continue
		case <-timerCh:
			return 0, nil, &net.OpError{Op: "read", Net: "udp", Err: osTimeoutErr{}}
		case <-m.closedCh:
			if timer != nil {
				timer.Stop()
			}
			return 0, nil, net.ErrClosed
		}
	}
}

func (m *muxPacketConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	select {
	case <-m.closedCh:
		return 0, net.ErrClosed
	default:
	}
	target := m.remoteAddr
	if ua, ok := addr.(*net.UDPAddr); ok && ua != nil {
		target = ua
	}
	return writeUDPPacket(m.udp, p, target, m.connected)
}

func (m *muxPacketConn) Close() error {
	m.closeOnce.Do(func() {
		close(m.closedCh)
		_ = m.udp.Close()
	})
	return nil
}

func (m *muxPacketConn) LocalAddr() net.Addr {
	return m.udp.LocalAddr()
}

func (m *muxPacketConn) SetDeadline(t time.Time) error {
	_ = m.SetReadDeadline(t)
	return m.SetWriteDeadline(t)
}

func (m *muxPacketConn) SetReadDeadline(t time.Time) error {
	if t.IsZero() {
		m.readDead.Store(0)
	} else {
		m.readDead.Store(t.UnixNano())
	}
	m.dlMu.Lock()
	close(m.dlNotifyCh)
	m.dlNotifyCh = make(chan struct{})
	m.dlMu.Unlock()
	return nil
}

func (m *muxPacketConn) SetWriteDeadline(t time.Time) error {
	return m.udp.SetWriteDeadline(t)
}

type osTimeoutErr struct{}

func (osTimeoutErr) Error() string   { return "i/o timeout" }
func (osTimeoutErr) Timeout() bool   { return true }
func (osTimeoutErr) Temporary() bool { return true }

func newSlotTransport(parentCtx context.Context, cfg ConnectConfig, cbs EventCallbacks) *SlotTransport {
	ctx, cancel := context.WithCancel(parentCtx)
	var allocTxID [12]byte
	_, _ = rand.Read(allocTxID[:])
	nowNano := time.Now().UnixNano()
	st := &SlotTransport{
		slot:             cfg.Slot,
		txID:             cfg.TxID,
		cfg:              cfg,
		cbs:              cbs,
		ctx:              ctx,
		cancel:           cancel,
		participantPIDs:  append([]int(nil), cfg.ParticipantPIDs...),
		dialStartedAt:    time.Now(),
		allocTxID:        allocTxID,
		allocatedCh:      make(chan struct{}),
		allocateSignalCh: make(chan struct{}, 1),
		localUfrag:       randomAlphaNum(16),
		localIcePwd:      randomAlphaNum(24),
		icePwd:           DeriveIcePwd(cfg.IntegrityKey, cfg.ICEPwd),
	}
	st.lastPongAt.Store(nowNano)
	st.lastPeerMediaAt.Store(nowNano)
	return st
}

func shouldPreferRawUDP(cfg ConnectConfig) bool {
	return cfg.PreferRawUDP
}

// DialAndAllocate connects a slot via ICE-Lite -> DTLS -> SCTP -> STUN Allocate with automatic
// Raw UDP fallback (or Raw UDP first only when explicitly opted in via PreferRawUDP).
func DialAndAllocate(parentCtx context.Context, cfg ConnectConfig, cbs EventCallbacks) (*SlotTransport, error) {
	if len(cfg.Endpoints) == 0 {
		return nil, errors.New("no relay endpoints provided")
	}

	pinnedFP := strings.TrimSpace(cfg.PinnedFingerprint)
	hasExplicitPin := pinnedFP != ""
	var expectedPin []byte
	if hasExplicitPin {
		var err error
		expectedPin, err = ParseFingerprintHex(pinnedFP)
		if err != nil {
			return nil, err
		}
	}

	if !hasExplicitPin && shouldPreferRawUDP(cfg) {
		if st, err := dialRawUDPAndAllocate(parentCtx, cfg, cbs); err == nil {
			return st, nil
		}
		if parentCtx.Err() != nil {
			return nil, parentCtx.Err()
		}
		return dialSCTPAndAllocate(parentCtx, cfg, cbs, nil)
	}

	st, err := dialSCTPAndAllocate(parentCtx, cfg, cbs, expectedPin)
	if err == nil {
		return st, nil
	}
	if hasExplicitPin || parentCtx.Err() != nil {
		return nil, err
	}
	if rawSt, rawErr := dialRawUDPAndAllocate(parentCtx, cfg, cbs); rawErr == nil {
		return rawSt, nil
	}
	return nil, err
}

type dtlsCandidateResult struct {
	conn        *net.UDPConn
	rAddr       *net.UDPAddr
	ep          EndpointSpec
	port        int
	muxConn     *muxPacketConn
	dtlsConn    *dtls.Conn
	sctpAssoc   *sctp.Association
	dataStream  *sctp.Stream
	remoteUfrag string
}

func (r *dtlsCandidateResult) close() {
	if r == nil {
		return
	}
	if r.dataStream != nil {
		_ = r.dataStream.Close()
	}
	if r.sctpAssoc != nil {
		_ = r.sctpAssoc.Close()
	}
	if r.dtlsConn != nil {
		_ = r.dtlsConn.Close()
	}
	if r.muxConn != nil {
		_ = r.muxConn.Close()
	}
	if r.conn != nil {
		_ = r.conn.Close()
	}
}

func (st *SlotTransport) raceDirectDTLSAndSCTP(ctx context.Context, expectedPin []byte) (*dtlsCandidateResult, error) {
	allCandidates := expandRaceCandidates(st.cfg.Endpoints)
	if len(allCandidates) == 0 {
		return nil, errors.New("no valid relay candidates")
	}

	// Prioritize IPv4 candidates when capping concurrent DTLS+SCTP dials.
	ordered := make([]raceCandidate, 0, len(allCandidates))
	for _, c := range allCandidates {
		if !c.ep.IsIPv6 && !strings.Contains(c.ep.IP, ":") {
			ordered = append(ordered, c)
		}
	}
	for _, c := range allCandidates {
		if c.ep.IsIPv6 || strings.Contains(c.ep.IP, ":") {
			ordered = append(ordered, c)
		}
	}
	const maxConcurrentDials = 4
	if len(ordered) > maxConcurrentDials {
		ordered = ordered[:maxConcurrentDials]
	}

	clientCert, err := generateEphemeralClientCert()
	if err != nil {
		return nil, err
	}
	dtlsOpts := []dtls.ClientOption{
		dtls.WithCertificates(clientCert),
		dtls.WithInsecureSkipVerify(true),
		dtls.WithExtendedMasterSecret(dtls.RequestExtendedMasterSecret),
	}
	if len(expectedPin) == 32 {
		dtlsOpts = append(dtlsOpts, dtls.WithVerifyPeerCertificate(func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return errors.New("missing peer DTLS certificate")
			}
			sum := sha256.Sum256(rawCerts[0])
			if subtle.ConstantTimeCompare(sum[:], expectedPin) != 1 {
				return fmt.Errorf("DTLS fingerprint mismatch: got %x", sum[:])
			}
			return nil
		}))
	}

	has3480Candidate := false
	for _, c := range ordered {
		if c.port == 3480 {
			has3480Candidate = true
			break
		}
	}

	var tbBuf [8]byte
	_, _ = rand.Read(tbBuf[:])
	tieBreaker := binary.BigEndian.Uint64(tbBuf[:])

	raceCtx, raceCancel := context.WithTimeout(ctx, dtlsTimeout)
	defer raceCancel()

	type dialOutcome struct {
		res *dtlsCandidateResult
		err error
	}
	outcomeCh := make(chan dialOutcome, len(ordered))
	var claimed atomic.Bool

	launched := 0
	for _, cand := range ordered {
		launched++
		go func(rc raceCandidate) {
			network := "udp4"
			if rc.ep.IsIPv6 || strings.Contains(rc.ep.IP, ":") {
				network = "udp6"
			}
			rAddr, rErr := net.ResolveUDPAddr(network, net.JoinHostPort(rc.ep.IP, fmt.Sprintf("%d", rc.port)))
			if rErr != nil {
				outcomeCh <- dialOutcome{err: rErr}
				return
			}
			udpConn, uErr := net.DialUDP(network, nil, rAddr)
			connectedUDP := true
			if uErr != nil {
				udpConn, uErr = net.ListenUDP(network, nil)
				connectedUDP = false
			}
			if uErr != nil {
				outcomeCh <- dialOutcome{err: uErr}
				return
			}

			var remoteUfrag string
			if len(rc.ep.AuthToken) > 0 {
				remoteUfrag = base64.StdEncoding.EncodeToString(rc.ep.AuthToken)
			} else if len(rc.ep.RelayToken) > 0 {
				remoteUfrag = base64.StdEncoding.EncodeToString(rc.ep.RelayToken)
			}

			// Send one non-blocking ICE Binding Request so ICE-lite relays learn the peer ufrag
			// without stalling DTLS when <auth_token> or 0x0101 binding responses are absent.
			if st.icePwd != "" && remoteUfrag != "" {
				username := remoteUfrag + ":" + st.localUfrag
				if reqPkt, bErr := buildICEBindingRequest(username, st.icePwd, tieBreaker); bErr == nil {
					_, _ = writeUDPPacket(udpConn, reqPkt, rAddr, connectedUDP)
				}
			}

			muxConn := newMuxPacketConn(udpConn, rAddr, st.localIcePwd, connectedUDP)
			res := &dtlsCandidateResult{
				conn:        udpConn,
				rAddr:       rAddr,
				ep:          rc.ep,
				port:        rc.port,
				muxConn:     muxConn,
				remoteUfrag: remoteUfrag,
			}

			dtlsConn, dErr := dtls.ClientWithOptions(muxConn, rAddr, dtlsOpts...)
			if dErr != nil {
				res.close()
				outcomeCh <- dialOutcome{err: fmt.Errorf("dtls init failed: %w", dErr)}
				return
			}
			res.dtlsConn = dtlsConn

			if hErr := dtlsConn.HandshakeContext(raceCtx); hErr != nil {
				res.close()
				outcomeCh <- dialOutcome{err: fmt.Errorf("dtls handshake failed: %w", hErr)}
				return
			}

			// Guard sctp.ClientWithOptions so cancellation tears down dtlsConn/muxConn immediately.
			sctpDone := make(chan struct {
				assoc *sctp.Association
				err   error
			}, 1)
			go func() {
				a, sErr := sctp.ClientWithOptions(
					sctp.WithNetConn(dtlsConn),
					sctp.WithMaxReceiveBufferSize(1024*1024),
					sctp.WithMaxMessageSize(65536),
					sctp.WithLoggerFactory(logging.NewDefaultLoggerFactory()),
				)
				sctpDone <- struct {
					assoc *sctp.Association
					err   error
				}{assoc: a, err: sErr}
			}()

			var assoc *sctp.Association
			sctpTimer := time.NewTimer(sctpTimeout)
			select {
			case sRes := <-sctpDone:
				sctpTimer.Stop()
				if sRes.err != nil {
					res.close()
					outcomeCh <- dialOutcome{err: fmt.Errorf("sctp client failed: %w", sRes.err)}
					return
				}
				assoc = sRes.assoc
			case <-sctpTimer.C:
				res.close()
				go func() {
					sRes := <-sctpDone
					if sRes.assoc != nil {
						_ = sRes.assoc.Close()
					}
				}()
				outcomeCh <- dialOutcome{err: errors.New("sctp handshake timed out")}
				return
			case <-raceCtx.Done():
				sctpTimer.Stop()
				res.close()
				go func() {
					sRes := <-sctpDone
					if sRes.assoc != nil {
						_ = sRes.assoc.Close()
					}
				}()
				outcomeCh <- dialOutcome{err: raceCtx.Err()}
				return
			}
			res.sctpAssoc = assoc

			stream, oErr := assoc.OpenStream(0, sctp.PayloadTypeWebRTCBinary)
			if oErr != nil {
				res.close()
				outcomeCh <- dialOutcome{err: fmt.Errorf("sctp open stream 0 failed: %w", oErr)}
				return
			}
			stream.SetReliabilityParams(true, sctp.ReliabilityTypeRexmit, 0)
			res.dataStream = stream

			if claimed.Load() || raceCtx.Err() != nil {
				res.close()
				outcomeCh <- dialOutcome{err: context.Canceled}
				return
			}
			outcomeCh <- dialOutcome{res: res}
		}(cand)
	}

	var fallback *dtlsCandidateResult
	var lastErr error
	var graceTimer *time.Timer
	var graceCh <-chan time.Time
	defer func() {
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()

	finishWin := func(win *dtlsCandidateResult) *dtlsCandidateResult {
		claimed.Store(true)
		if fallback != nil && fallback != win {
			fallback.close()
			fallback = nil
		}
		raceCancel()
		// Drain any concurrently completed losing candidates asynchronously so sockets close promptly.
		go func(rem int) {
			for i := 0; i < rem; i++ {
				out := <-outcomeCh
				if out.res != nil && out.res != win {
					out.res.close()
				}
			}
		}(launched)
		return win
	}

	remaining := launched
	for remaining > 0 {
		select {
		case out := <-outcomeCh:
			launched--
			remaining--
			if out.res == nil {
				if out.err != nil {
					lastErr = out.err
				}
				continue
			}
			if out.res.port == 3480 || !has3480Candidate {
				return finishWin(out.res), nil
			}
			if fallback == nil {
				fallback = out.res
				graceTimer = time.NewTimer(webClientPortGrace)
				graceCh = graceTimer.C
			} else {
				out.res.close()
			}
		case <-graceCh:
			if fallback != nil {
				return finishWin(fallback), nil
			}
		case <-raceCtx.Done():
			if fallback != nil {
				return finishWin(fallback), nil
			}
			raceCancel()
			go func(rem int) {
				for i := 0; i < rem; i++ {
					out := <-outcomeCh
					if out.res != nil {
						out.res.close()
					}
				}
			}(launched)
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, errors.New("direct DTLS/SCTP relay race timed out")
		}
	}

	if fallback != nil {
		return finishWin(fallback), nil
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, errors.New("all direct DTLS/SCTP relay candidates failed")
}

func dialSCTPAndAllocate(parentCtx context.Context, cfg ConnectConfig, cbs EventCallbacks, expectedPin []byte) (*SlotTransport, error) {
	st := newSlotTransport(parentCtx, cfg, cbs)
	ctx := st.ctx

	// Layers 1-3: Concurrent direct UDP -> DTLS -> SCTP -> Stream 0 race (preferring 3480 within webClientPortGrace).
	win, err := st.raceDirectDTLSAndSCTP(ctx, expectedPin)
	if err != nil {
		st.Close("dtls_sctp_failed")
		return nil, err
	}
	st.winnerConn = win.conn
	st.winnerAddr = win.rAddr
	st.winnerEndpoint = win.ep
	st.winnerPort = win.port
	st.remoteUfrag = win.remoteUfrag
	st.muxConn = win.muxConn
	st.dtlsConn = win.dtlsConn
	st.sctpAssoc = win.sctpAssoc
	st.dataStream = win.dataStream

	// Start Layer 4 read loop, STUN Allocate burst loop, and 1s keepalive watchdog.
	st.wg.Add(3)
	go st.dcReadLoop()
	go st.allocateLoop()
	go st.keepaliveLoop()

	return st.waitAllocated()
}

func dialRawUDPAndAllocate(parentCtx context.Context, cfg ConnectConfig, cbs EventCallbacks) (*SlotTransport, error) {
	// Collect up to 4 dialable endpoints (preferring IPv4 first, then IPv6), preserving relay RTT order.
	candidates := make([]EndpointSpec, 0, len(cfg.Endpoints))
	seen := make(map[string]struct{}, len(cfg.Endpoints))
	addCand := func(ep EndpointSpec) {
		if ep.Port <= 0 || len(ep.RelayToken) == 0 {
			return
		}
		key := fmt.Sprintf("%s:%d", ep.IP, ep.Port)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		candidates = append(candidates, ep)
	}
	for _, ep := range cfg.Endpoints {
		if !ep.IsIPv6 && !strings.Contains(ep.IP, ":") {
			addCand(ep)
		}
	}
	for _, ep := range cfg.Endpoints {
		if ep.IsIPv6 || strings.Contains(ep.IP, ":") {
			addCand(ep)
		}
	}
	if len(candidates) == 0 {
		return nil, errors.New("no usable endpoint for raw UDP relay")
	}
	if len(candidates) > 4 {
		candidates = candidates[:4]
	}

	// Fast path for single candidate.
	if len(candidates) == 1 {
		return dialSingleRawUDPAndAllocate(parentCtx, parentCtx, cfg, cbs, candidates[0])
	}

	// Concurrent race across candidate relays so the fastest reachable SFU wins immediately.
	raceCtx, raceCancel := context.WithCancel(parentCtx)
	defer raceCancel()

	type rawOutcome struct {
		st  *SlotTransport
		err error
	}
	outCh := make(chan rawOutcome, len(candidates))
	for _, cand := range candidates {
		go func(ep EndpointSpec) {
			st, err := dialSingleRawUDPAndAllocate(parentCtx, raceCtx, cfg, cbs, ep)
			outCh <- rawOutcome{st: st, err: err}
		}(cand)
	}

	var lastErr error
	for i := 0; i < len(candidates); i++ {
		res := <-outCh
		if res.st != nil {
			raceCancel()
			rem := len(candidates) - 1 - i
			go func(left int) {
				for j := 0; j < left; j++ {
					loser := <-outCh
					if loser.st != nil {
						loser.st.Close("raw_udp_race_lost")
					}
				}
			}(rem)
			return res.st, nil
		}
		if res.err != nil {
			lastErr = res.err
		}
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, errors.New("all raw UDP relay candidates failed")
}

func dialSingleRawUDPAndAllocate(parentCtx context.Context, waitCtx context.Context, cfg ConnectConfig, cbs EventCallbacks, picked EndpointSpec) (*SlotTransport, error) {
	network := "udp4"
	if picked.IsIPv6 || strings.Contains(picked.IP, ":") {
		network = "udp6"
	}
	rAddr, err := net.ResolveUDPAddr(network, net.JoinHostPort(picked.IP, fmt.Sprintf("%d", picked.Port)))
	if err != nil {
		return nil, err
	}
	conn, err := net.DialUDP(network, nil, rAddr)
	if err != nil {
		return nil, err
	}

	st := newSlotTransport(parentCtx, cfg, cbs)
	st.isRawUDP = true
	st.rawUDP = conn
	st.winnerAddr = rAddr
	st.winnerEndpoint = picked
	st.winnerPort = picked.Port

	st.wg.Add(3)
	go st.rawReadLoop()
	go st.allocateLoop()
	go st.keepaliveLoop()

	return st.waitAllocatedWithCtx(waitCtx)
}

func (st *SlotTransport) waitAllocated() (*SlotTransport, error) {
	return st.waitAllocatedWithCtx(st.ctx)
}

func (st *SlotTransport) waitAllocatedWithCtx(waitCtx context.Context) (*SlotTransport, error) {
	allocTimer := time.NewTimer(allocateTimeout)
	defer allocTimer.Stop()
	select {
	case <-st.allocatedCh:
		rttMs := time.Since(st.dialStartedAt).Milliseconds()
		st.mu.Lock()
		st.dialRttMs = rttMs
		st.mu.Unlock()
		if st.cbs.OnAllocated != nil {
			st.cbs.OnAllocated(st.slot, st.txID, st.winnerEndpoint.IP, st.winnerPort, rttMs)
		}
		return st, nil
	case <-allocTimer.C:
		code := int(st.lastAllocErrCode.Load())
		reason, _ := st.lastAllocErrMsg.Load().(string)
		if reason == "" {
			reason = "stun_allocate_timeout"
		}
		st.Close(reason)
		return nil, &RelayError{Code: code, Reason: reason}
	case <-waitCtx.Done():
		st.Close("canceled")
		return nil, waitCtx.Err()
	case <-st.ctx.Done():
		st.Close("canceled")
		return nil, st.ctx.Err()
	}
}

type iceRaceResult struct {
	conn  *net.UDPConn
	rAddr *net.UDPAddr
	ep    EndpointSpec
	port  int
}

func (st *SlotTransport) raceICE(ctx context.Context) (*iceRaceResult, error) {
	candidates := expandRaceCandidates(st.cfg.Endpoints)
	if len(candidates) == 0 {
		return nil, errors.New("no valid ICE relay candidates")
	}

	var tbBuf [8]byte
	_, _ = rand.Read(tbBuf[:])
	tieBreaker := binary.BigEndian.Uint64(tbBuf[:])

	raceCtx, raceCancel := context.WithTimeout(ctx, iceRaceTimeout)
	defer raceCancel()

	has3480Candidate := false
	for _, c := range candidates {
		if c.port == 3480 {
			has3480Candidate = true
			break
		}
	}

	winCh := make(chan iceRaceResult, len(candidates))
	conns := make([]*net.UDPConn, len(candidates))
	var claimed atomic.Bool

	var wg sync.WaitGroup
	for idx, cand := range candidates {
		network := "udp4"
		if cand.ep.IsIPv6 || strings.Contains(cand.ep.IP, ":") {
			network = "udp6"
		}
		rAddr, err := net.ResolveUDPAddr(network, net.JoinHostPort(cand.ep.IP, fmt.Sprintf("%d", cand.port)))
		if err != nil {
			continue
		}
		udpConn, err := net.ListenUDP(network, nil)
		if err != nil {
			continue
		}
		conns[idx] = udpConn

		var remoteUfrag string
		if len(cand.ep.AuthToken) > 0 {
			remoteUfrag = base64.StdEncoding.EncodeToString(cand.ep.AuthToken)
		} else {
			remoteUfrag = base64.StdEncoding.EncodeToString(cand.ep.RelayToken)
		}
		username := remoteUfrag + ":" + st.localUfrag
		reqPkt, err := buildICEBindingRequest(username, st.icePwd, tieBreaker)
		if err != nil {
			_ = udpConn.Close()
			conns[idx] = nil
			continue
		}

		wg.Add(2)
		// Sender goroutine
		go func(c *net.UDPConn, target *net.UDPAddr, pkt []byte) {
			defer wg.Done()
			ticker := time.NewTicker(iceRetryInterval)
			defer ticker.Stop()
			_, _ = c.WriteToUDP(pkt, target)
			for {
				select {
				case <-raceCtx.Done():
					return
				case <-ticker.C:
					_, _ = c.WriteToUDP(pkt, target)
				}
			}
		}(udpConn, rAddr, reqPkt)

		// Receiver goroutine
		go func(i int, c *net.UDPConn, target *net.UDPAddr, rc raceCandidate) {
			defer wg.Done()
			buf := make([]byte, 2048)
			for {
				_ = c.SetReadDeadline(time.Now().Add(250 * time.Millisecond))
				n, _, err := c.ReadFromUDP(buf)
				if err != nil {
					if raceCtx.Err() != nil {
						return
					}
					if ne, ok := err.(net.Error); ok && ne.Timeout() {
						continue
					}
					return
				}
				if n < 20 || !protocol.IsCompleteStunPacket(buf[:n]) {
					continue
				}
				msgType, ok := protocol.GetStunMessageType(buf[:n])
				if !ok || msgType != protocol.STUNMsgBindingSuccess {
					continue
				}
				_ = c.SetReadDeadline(time.Time{})
				select {
				case winCh <- iceRaceResult{conn: c, rAddr: target, ep: rc.ep, port: rc.port}:
				case <-raceCtx.Done():
				}
				return
			}
		}(idx, udpConn, rAddr, cand)
	}

	finishWin := func(win iceRaceResult) *iceRaceResult {
		claimed.Store(true)
		raceCancel()
		for _, c := range conns {
			if c != nil && c != win.conn {
				_ = c.Close()
			}
		}
		wg.Wait()
		return &win
	}

	var fallback *iceRaceResult
	var graceTimer *time.Timer
	var graceCh <-chan time.Time
	defer func() {
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()

	for {
		select {
		case win := <-winCh:
			if win.port == 3480 || !has3480Candidate {
				return finishWin(win), nil
			}
			if fallback == nil {
				copied := win
				fallback = &copied
				graceTimer = time.NewTimer(webClientPortGrace)
				graceCh = graceTimer.C
			}
		case <-graceCh:
			if fallback != nil {
				return finishWin(*fallback), nil
			}
		case <-raceCtx.Done():
			if fallback != nil && !claimed.Load() {
				return finishWin(*fallback), nil
			}
			for _, c := range conns {
				if c != nil {
					_ = c.Close()
				}
			}
			wg.Wait()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, errors.New("ICE dual-port race timed out without 0x0101 binding response")
		}
	}
}

func (st *SlotTransport) handleInboundPacket(pkt []byte) {
	if len(pkt) == 0 {
		return
	}
	inner, forwarded, err := protocol.UnwrapGroupForwardingPacket(pkt)
	if err != nil {
		return
	}
	pkt = inner

	kind := protocol.ClassifyRelayPacket(pkt)
	switch kind {
	case protocol.RelayPacketStun:
		if forwarded {
			return
		}
		if protocol.IsAllocateSuccess(pkt) {
			nowNano := time.Now().UnixNano()
			st.lastPongAt.Store(nowNano)
			st.reallocTriggered.Store(false)
			st.mu.Lock()
			already := st.allocated
			st.allocated = true
			st.mu.Unlock()
			if !already {
				close(st.allocatedCh)
			}
			st.answeredOnce.Do(func() {
				if st.cbs.OnAnswered != nil {
					rttMs := time.Since(st.dialStartedAt).Milliseconds()
					st.cbs.OnAnswered(st.slot, st.txID, st.winnerEndpoint.RelayName, st.winnerEndpoint.IP, st.winnerPort, rttMs)
				}
			})
		} else if protocol.IsAllocateError(pkt) {
			code, reason, ok := protocol.ParseStunErrorCode(pkt)
			if !ok {
				code = 400
				reason = "stun_allocate_error"
			}
			st.lastAllocErrCode.Store(int32(code))
			st.lastAllocErrMsg.Store(reason)
		} else if protocol.IsWhatsappPong(pkt, nil) {
			st.lastPongAt.Store(time.Now().UnixNano())
			st.reallocTriggered.Store(false)
		}
	case protocol.RelayPacketRtp, protocol.RelayPacketRtcp:
		st.lastPeerMediaAt.Store(time.Now().UnixNano())
		st.inboundMedia.Add(1)
		st.reallocTriggered.Store(false)
		if st.cbs.OnPeerMedia != nil {
			st.cbs.OnPeerMedia(st.slot)
		}
	}
}

func (st *SlotTransport) dcReadLoop() {
	defer st.wg.Done()
	buf := make([]byte, 65536)
	for {
		n, _, err := st.dataStream.ReadSCTP(buf)
		if err != nil {
			if st.ctx.Err() == nil && st.cbs.OnClosed != nil {
				st.cbs.OnClosed(st.slot, err.Error())
			}
			st.Close("sctp_read_closed")
			return
		}
		if n <= 0 {
			continue
		}
		st.handleInboundPacket(buf[:n])
	}
}

func (st *SlotTransport) rawReadLoop() {
	defer st.wg.Done()
	buf := make([]byte, 65536)
	for {
		n, err := st.rawUDP.Read(buf)
		if err != nil {
			if st.ctx.Err() == nil && st.cbs.OnClosed != nil {
				st.cbs.OnClosed(st.slot, err.Error())
			}
			st.Close("raw_udp_read_closed")
			return
		}
		if n <= 0 {
			continue
		}
		st.handleInboundPacket(buf[:n])
	}
}

func (st *SlotTransport) writePacket(pkt []byte) error {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return net.ErrClosed
	}
	if st.isRawUDP {
		conn := st.rawUDP
		st.mu.Unlock()
		if conn == nil {
			return net.ErrClosed
		}
		_, err := conn.Write(pkt)
		return err
	}
	stream := st.dataStream
	st.mu.Unlock()
	if stream == nil {
		return net.ErrClosed
	}
	_, err := stream.WriteSCTP(pkt, sctp.PayloadTypeWebRTCBinary)
	return err
}

func (st *SlotTransport) allocateLoop() {
	defer st.wg.Done()
	sendAlloc := func() {
		st.mu.Lock()
		if st.closed || (!st.isRawUDP && st.dataStream == nil) || (st.isRawUDP && st.rawUDP == nil) {
			st.mu.Unlock()
			return
		}
		pids := append([]int(nil), st.participantPIDs...)
		txID := append([]byte(nil), st.allocTxID[:]...)
		relayToken := append([]byte(nil), st.winnerEndpoint.RelayToken...)
		integrityKey := append([]byte(nil), st.cfg.IntegrityKey...)
		st.mu.Unlock()

		allocPort := st.winnerEndpoint.Port
		if allocPort <= 0 {
			allocPort = st.winnerPort
		}
		epXor, err := protocol.EncodeXorRelayEndpoint(st.winnerEndpoint.IP, allocPort)
		if err != nil {
			// Fallback to first IPv4 endpoint if winner was IPv6.
			for _, ep := range st.cfg.Endpoints {
				if !ep.IsIPv6 {
					fbPort := ep.Port
					if fbPort <= 0 {
						fbPort = allocPort
					}
					epXor, err = protocol.EncodeXorRelayEndpoint(ep.IP, fbPort)
					if err == nil {
						break
					}
				}
			}
		}
		if err != nil || len(epXor) < 6 {
			return
		}

		allocParams := protocol.AllocateRequestParams{
			TransactionID:   txID,
			RelayToken:      relayToken,
			EndpointXor:     epXor,
			IntegrityKey:    integrityKey,
			StreamSSRCs:     st.cfg.StreamPlan.StreamSSRCs,
			AppDataSSRC:     st.cfg.StreamPlan.AppDataSSRC,
			HBHFECSSRCs:     st.cfg.StreamPlan.HBHFECSSRCs,
			ParticipantPIDs: pids,
		}
		var pkt []byte
		if st.isRawUDP {
			pkt, err = protocol.BuildRawUDPGroupStunAllocateRequest(allocParams)
		} else {
			pkt, err = protocol.BuildWasmGroupStunAllocateRequest(allocParams)
		}
		if err != nil {
			return
		}
		_ = st.writePacket(pkt)
	}

	var burstCancel context.CancelFunc
	stopBurst := func() {
		if burstCancel != nil {
			burstCancel()
			burstCancel = nil
		}
	}
	defer stopBurst()

	startBurst := func() {
		stopBurst()
		sendAlloc()
		bCtx, bCancel := context.WithCancel(st.ctx)
		burstCancel = bCancel
		go func(ctx context.Context) {
			var prev time.Duration
			for _, delay := range allocateBurstDelays {
				wait := delay - prev
				prev = delay
				t := time.NewTimer(wait)
				select {
				case <-ctx.Done():
					t.Stop()
					return
				case <-t.C:
					sendAlloc()
				}
			}
		}(bCtx)
	}

	startBurst()
	refreshTicker := time.NewTicker(allocRefreshInterval)
	defer refreshTicker.Stop()

	for {
		select {
		case <-st.ctx.Done():
			return
		case <-st.allocateSignalCh:
			startBurst()
		case <-refreshTicker.C:
			sendAlloc()
		}
	}
}

func (st *SlotTransport) keepaliveLoop() {
	defer st.wg.Done()
	pingTicker := time.NewTicker(pingInterval)
	iceTicker := time.NewTicker(iceConsentInterval)
	defer pingTicker.Stop()
	defer iceTicker.Stop()

	for {
		select {
		case <-st.ctx.Done():
			return
		case <-pingTicker.C:
			_ = st.writePacket(protocol.BuildWhatsappPing(nil))
			st.mu.Lock()
			allocated := st.allocated
			closed := st.closed
			st.mu.Unlock()
			if closed || !allocated {
				continue
			}
			nowNano := time.Now().UnixNano()
			sincePong := time.Duration(nowNano - st.lastPongAt.Load())
			sinceMedia := time.Duration(nowNano - st.lastPeerMediaAt.Load())
			silent := sincePong
			if sinceMedia < silent {
				silent = sinceMedia
			}
			if silent > unresponsiveCloseAfter {
				if st.ctx.Err() == nil && st.cbs.OnClosed != nil {
					st.cbs.OnClosed(st.slot, "relay_unresponsive")
				}
				st.Close("relay_unresponsive")
				return
			}
			if silent > unresponsiveReallocAfter && st.reallocTriggered.CompareAndSwap(false, true) {
				select {
				case st.allocateSignalCh <- struct{}{}:
				default:
				}
			}
		case <-iceTicker.C:
			st.mu.Lock()
			closed := st.closed
			isRaw := st.isRawUDP
			udp := st.winnerConn
			rAddr := st.winnerAddr
			mux := st.muxConn
			username := st.remoteUfrag + ":" + st.localUfrag
			icePwd := st.icePwd
			st.mu.Unlock()
			if !closed && !isRaw && udp != nil && rAddr != nil {
				var tbBuf [8]byte
				_, _ = rand.Read(tbBuf[:])
				if pkt, err := buildICEBindingRequest(username, icePwd, binary.BigEndian.Uint64(tbBuf[:])); err == nil {
					_, _ = writeUDPPacket(udp, pkt, rAddr, mux != nil && mux.connected)
				}
			}
		}
	}
}

// InboundMediaCount returns the number of inbound RTP/RTCP packets seen on this slot.
func (st *SlotTransport) InboundMediaCount() uint64 {
	return st.inboundMedia.Load()
}

// IsHealthy reports whether this slot is open, allocated, and recently heard a pong or media.
func (st *SlotTransport) IsHealthy() bool {
	st.mu.Lock()
	open := !st.closed && st.allocated
	st.mu.Unlock()
	if !open {
		return false
	}
	nowNano := time.Now().UnixNano()
	sincePong := time.Duration(nowNano - st.lastPongAt.Load())
	sinceMedia := time.Duration(nowNano - st.lastPeerMediaAt.Load())
	return sincePong <= unresponsiveReallocAfter || sinceMedia <= unresponsiveReallocAfter
}

func canonicalPIDSet(pids []int) []int {
	if len(pids) == 0 {
		return nil
	}
	seen := make(map[int]struct{}, len(pids))
	out := make([]int, 0, len(pids))
	for _, p := range pids {
		if p < 0 {
			continue
		}
		if _, ok := seen[p]; ok {
			continue
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j] < out[i] {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

func sameCanonicalPIDs(a, b []int) bool {
	ca := canonicalPIDSet(a)
	cb := canonicalPIDSet(b)
	if len(ca) != len(cb) {
		return false
	}
	for i := range ca {
		if ca[i] != cb[i] {
			return false
		}
	}
	return true
}

// RefreshAllocate updates participant PIDs and triggers a fresh STUN Allocate burst on this slot.
// Whenever the normalized PID set changes, a fresh 12-byte STUN TransactionID is minted so the SFU
// never treats the subscription change as a cached retransmission of a prior Allocate.
func (st *SlotTransport) RefreshAllocate(pids []int) {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return
	}
	changed := !sameCanonicalPIDs(st.participantPIDs, pids)
	st.participantPIDs = append([]int(nil), pids...)
	if changed {
		var nextTx [12]byte
		if _, err := rand.Read(nextTx[:]); err == nil {
			st.allocTxID = nextTx
		}
	}
	st.mu.Unlock()
	if !changed {
		return
	}
	select {
	case st.allocateSignalCh <- struct{}{}:
	default:
	}
}

// ReregisterInPlace updates relay token, integrity key, and optional participant PIDs on an
// existing open socket / DataChannel (preserving the 5-tuple with zero handover interruption,
// matching zapo WaSctpRelay.reregisterInPlace) and triggers a fresh registration burst.
func (st *SlotTransport) ReregisterInPlace(relayToken []byte, integrityKey []byte, pids []int) bool {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return false
	}
	if len(relayToken) > 0 {
		st.winnerEndpoint.RelayToken = append([]byte(nil), relayToken...)
	}
	if len(integrityKey) > 0 {
		st.cfg.IntegrityKey = append([]byte(nil), integrityKey...)
	}
	if pids != nil {
		st.participantPIDs = append([]int(nil), pids...)
	}
	var nextTx [12]byte
	if _, err := rand.Read(nextTx[:]); err == nil {
		st.allocTxID = nextTx
	}
	st.mu.Unlock()

	select {
	case st.allocateSignalCh <- struct{}{}:
	default:
	}
	return true
}

// SendRTP writes a protected E2E-SRTP RTP/SRTCP packet onto DataChannel Stream 0 or Raw UDP.
func (st *SlotTransport) SendRTP(pkt []byte) error {
	return st.writePacket(pkt)
}

// EndpointLabel returns `ip:port` of the active relay connection.
func (st *SlotTransport) EndpointLabel() string {
	return fmt.Sprintf("%s:%d", st.winnerEndpoint.IP, st.winnerPort)
}

// TransportMode returns "raw_udp" for raw UDP legs and "sctp" for ICE/DTLS/SCTP legs.
func (st *SlotTransport) TransportMode() string {
	if st.isRawUDP {
		return "raw_udp"
	}
	return "sctp"
}

// Info returns the winning IP, port, txID, and measured RTT in ms for event reporting.
func (st *SlotTransport) Info() (string, int, int, int64) {
	st.mu.Lock()
	rtt := st.dialRttMs
	st.mu.Unlock()
	return st.winnerEndpoint.IP, st.winnerPort, st.txID, rtt
}

// Close tears down the SCTP, DTLS, and UDP transport cleanly.
func (st *SlotTransport) Close(reason string) {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return
	}
	st.closed = true
	stream := st.dataStream
	assoc := st.sctpAssoc
	dtlsConn := st.dtlsConn
	muxConn := st.muxConn
	udpConn := st.winnerConn
	rawConn := st.rawUDP
	st.mu.Unlock()

	st.cancel()
	if stream != nil {
		_ = stream.Close()
	}
	if assoc != nil {
		_ = assoc.Close()
	}
	if dtlsConn != nil {
		_ = dtlsConn.Close()
	}
	if muxConn != nil {
		_ = muxConn.Close()
	}
	if udpConn != nil {
		_ = udpConn.Close()
	}
	if rawConn != nil {
		_ = rawConn.Close()
	}
}
