package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"marimo/voip-core/protocol"
	"marimo/voip-core/relay"
)

type endpointInput struct {
	IP           string `json:"ip"`
	Port         int    `json:"port"`
	IsIPv6       bool   `json:"isIpv6"`
	RelayName    string `json:"relayName"`
	TokenB64     string `json:"tokenB64"`
	AuthTokenB64 string `json:"authTokenB64"`
}

type commandInput struct {
	Cmd               string          `json:"cmd"`
	CallID            string          `json:"callId"`
	SelfLid           string          `json:"selfLid"`
	EpochKeyB64       string          `json:"epochKeyB64"`
	WarpMITagLen      int             `json:"warpMiTagLen"`
	Slot              string          `json:"slot"`
	FromSlot          string          `json:"fromSlot"`
	ToSlot            string          `json:"toSlot"`
	TxID              int             `json:"txId"`
	EpochTxID         int             `json:"epochTxId"`
	Endpoints         []endpointInput `json:"endpoints"`
	RelayTokenB64     string          `json:"relayTokenB64"`
	KeyB64            string          `json:"keyB64"`
	ICEPwd            string          `json:"icePwd"`
	SelfPID           int             `json:"selfPid"`
	ParticipantPIDs   []int           `json:"participantPids"`
	PinnedFingerprint string          `json:"pinnedFingerprint"`
	PreferRawUDP      bool            `json:"preferRawUdp"`
	Muted             bool            `json:"muted"`
	Reason            string          `json:"reason"`
}

type opusFrame struct {
	durationMs uint16
	payload    []byte
}

type katRequest struct {
	CallID           string `json:"callId"`
	SelfLid          string `json:"selfLid"`
	SlotWord         uint32 `json:"slotWord"`
	EpochKeyHex      string `json:"epochKeyHex"`
	Seq              uint16 `json:"seq"`
	Timestamp        uint32 `json:"timestamp"`
	ROC              uint32 `json:"roc"`
	PayloadHex       string `json:"payloadHex"`
	WarpMITagLen     int    `json:"warpMiTagLen"`
	RelayTokenHex    string `json:"relayTokenHex"`
	IntegrityKeyHex  string `json:"integrityKeyHex"`
	RelayIP          string `json:"relayIp"`
	RelayPort        int    `json:"relayPort"`
	TransactionIDHex string `json:"transactionIdHex"`
	ParticipantPIDs  []int  `json:"participantPids"`
}

type katResponse struct {
	FormattedLid string   `json:"formattedLid"`
	SlotSSRC     uint32   `json:"slotSsrc"`
	AudioSSRC    uint32   `json:"audioSsrc"`
	AppDataSSRC  uint32   `json:"appDataSsrc"`
	HBHFECSSRCs  []uint32 `json:"hbhFecSsrcs"`
	CipherKeyHex string   `json:"cipherKeyHex"`
	AuthKeyHex   string   `json:"authKeyHex"`
	SaltHex      string   `json:"saltHex"`
	RTPPacketHex string   `json:"rtpPacketHex"`
	StunAllocHex string   `json:"stunAllocHex"`
}

func runKAT() int {
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat read stdin: %v\n", err)
		return 1
	}
	var req katRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		fmt.Fprintf(os.Stderr, "kat unmarshal: %v\n", err)
		return 1
	}

	plan := protocol.DeriveLocalStreamPlan(req.CallID, req.SelfLid)
	slotSSRC := protocol.DeriveWasmParticipantSSRC(req.CallID, req.SelfLid, req.SlotWord)
	epoch, err := hex.DecodeString(req.EpochKeyHex)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat epoch hex: %v\n", err)
		return 1
	}
	keys, err := protocol.DeriveE2ESRTPKeys(epoch, req.SelfLid)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat derive keys: %v\n", err)
		return 1
	}
	payload, err := hex.DecodeString(req.PayloadHex)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat payload hex: %v\n", err)
		return 1
	}
	tagLen := req.WarpMITagLen
	if tagLen <= 0 {
		tagLen = protocol.DefaultWarpMITagLen
	}
	rtpPkt, err := protocol.ProtectAudioRTPPacket(
		keys,
		plan.AudioSSRC,
		req.Seq,
		req.Timestamp,
		req.ROC,
		payload,
		protocol.RTPPayloadTypeWhatsAppAudio,
		tagLen,
		false,
	)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat protect rtp: %v\n", err)
		return 1
	}

	relayToken, err := hex.DecodeString(req.RelayTokenHex)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat relayToken hex: %v\n", err)
		return 1
	}
	integrityKey, err := hex.DecodeString(req.IntegrityKeyHex)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat integrityKey hex: %v\n", err)
		return 1
	}
	txID, err := hex.DecodeString(req.TransactionIDHex)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat txId hex: %v\n", err)
		return 1
	}
	epXor, err := protocol.EncodeXorRelayEndpoint(req.RelayIP, req.RelayPort)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat endpointXor: %v\n", err)
		return 1
	}
	stunPkt, err := protocol.BuildWasmGroupStunAllocateRequest(protocol.AllocateRequestParams{
		TransactionID:   txID,
		RelayToken:      relayToken,
		EndpointXor:     epXor,
		IntegrityKey:    integrityKey,
		StreamSSRCs:     plan.StreamSSRCs,
		AppDataSSRC:     plan.AppDataSSRC,
		HBHFECSSRCs:     plan.HBHFECSSRCs,
		ParticipantPIDs: req.ParticipantPIDs,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "kat stun alloc: %v\n", err)
		return 1
	}

	resp := katResponse{
		FormattedLid: protocol.FormatParticipantID(req.SelfLid),
		SlotSSRC:     slotSSRC,
		AudioSSRC:    plan.AudioSSRC,
		AppDataSSRC:  plan.AppDataSSRC,
		HBHFECSSRCs:  []uint32{plan.HBHFECSSRCs[0], plan.HBHFECSSRCs[1]},
		CipherKeyHex: hex.EncodeToString(keys.CipherKey),
		AuthKeyHex:   hex.EncodeToString(keys.AuthKey),
		SaltHex:      hex.EncodeToString(keys.Salt),
		RTPPacketHex: hex.EncodeToString(rtpPkt),
		StunAllocHex: hex.EncodeToString(stunPkt),
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(resp); err != nil {
		fmt.Fprintf(os.Stderr, "kat encode: %v\n", err)
		return 1
	}
	return 0
}

type sidecarController struct {
	ctx    context.Context
	cancel context.CancelFunc

	outMu sync.Mutex

	sessionMu       sync.RWMutex
	callID          string
	selfLid         string
	lastEpochRaw    []byte
	warpMITagLen    int
	streamPlan      protocol.LocalStreamPlan
	participantPIDs []int
	hasPIDSnapshot  bool

	slotsMu         sync.Mutex
	slots           map[string]*relay.SlotTransport
	drainingSlot    *relay.SlotTransport
	drainingTimer   *time.Timer
	activeSlot      atomic.Pointer[relay.SlotTransport]
	activeKeys      atomic.Pointer[protocol.E2ESRTPKeys]
	activeSRTCPKeys atomic.Pointer[protocol.E2ESRTPKeys]
	rtcpCname       [protocol.WhatsAppRTCPCNAMELen]byte
	srtcpIndex      atomic.Uint32
	muted           atomic.Bool

	ringCh           chan opusFrame
	packetsSent      atomic.Uint64
	audioFramesSent  atomic.Uint64
	packetsDropped   atomic.Uint64
	packetsReceived  atomic.Uint64
	underruns        atomic.Uint64
	audioOctetsSent  atomic.Uint64
	lastRTPTimestamp atomic.Uint32

	audioAuth []byte
	listener  net.Listener

	stopOnce   sync.Once
	stopReason string
}

func newSidecarController() (*sidecarController, error) {
	authBytes := make([]byte, 16)
	if _, err := rand.Read(authBytes); err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	sc := &sidecarController{
		ctx:          ctx,
		cancel:       cancel,
		warpMITagLen: protocol.DefaultWarpMITagLen,
		slots:        make(map[string]*relay.SlotTransport),
		ringCh:       make(chan opusFrame, 200),
		audioAuth:    authBytes,
		listener:     ln,
	}
	sc.srtcpIndex.Store(1)
	return sc, nil
}

func (sc *sidecarController) emit(payload map[string]any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	sc.outMu.Lock()
	defer sc.outMu.Unlock()
	_, _ = os.Stdout.Write(raw)
	_, _ = os.Stdout.Write([]byte{'\n'})
}

func (sc *sidecarController) acceptAudioLoop() {
	for {
		conn, err := sc.listener.Accept()
		if err != nil {
			return
		}
		go sc.handleAudioConn(conn)
	}
}

func (sc *sidecarController) handleAudioConn(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var tokenBuf [16]byte
	if _, err := io.ReadFull(conn, tokenBuf[:]); err != nil {
		return
	}
	if subtle.ConstantTimeCompare(tokenBuf[:], sc.audioAuth) != 1 {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})

	var hdr [4]byte
	for {
		if _, err := io.ReadFull(conn, hdr[:]); err != nil {
			return
		}
		durationMs := binary.BigEndian.Uint16(hdr[0:2])
		payloadLen := binary.BigEndian.Uint16(hdr[2:4])
		if durationMs == 0 {
			durationMs = 60
		}
		if payloadLen == 0 || payloadLen > 4096 {
			continue
		}
		payload := make([]byte, payloadLen)
		if _, err := io.ReadFull(conn, payload); err != nil {
			return
		}
		select {
		case sc.ringCh <- opusFrame{durationMs: durationMs, payload: payload}:
		case <-sc.ctx.Done():
			return
		}
	}
}

func (sc *sidecarController) sendSyncSenderReport(slot *relay.SlotTransport, nowUnixMs int64, rtpTimestamp uint32) {
	srtcpKeys := sc.activeSRTCPKeys.Load()
	if slot == nil || srtcpKeys == nil {
		return
	}
	sc.sessionMu.RLock()
	ssrc := sc.streamPlan.AudioSSRC
	cname := sc.rtcpCname
	sc.sessionMu.RUnlock()
	if ssrc == 0 {
		return
	}
	plain := protocol.BuildSenderReportWithSDES(
		ssrc,
		nowUnixMs,
		rtpTimestamp,
		uint32(sc.packetsSent.Load()),
		uint32(sc.audioOctetsSent.Load()),
		cname,
	)
	idx := sc.srtcpIndex.Add(1) - 1
	if srtcpPkt, err := protocol.ProtectSRTCP(srtcpKeys, ssrc, idx, plain); err == nil {
		_ = slot.SendRTP(srtcpPkt)
	}
}

func (sc *sidecarController) audioPacerLoop() {
	var seq uint16 = 1
	var roc uint32 = 0
	var timestamp uint32 = 0
	inSilence := true
	hadAudio := false
	warmupSent := 0
	emptyTicks := 0
	standbyTicks := 0
	ticksSinceSR := 0
	sidPayload := []byte{protocol.MLowSIDByte}
	// Authentic 14-byte Meta MLow SMPL 60 ms silence frame (TOC 0x10: VAD=0, 960 samples).
	silentSMPL := []byte{0x10, 0xb8, 0x14, 0x14, 0xc2, 0xf1, 0x7d, 0x3a, 0xbf, 0x63, 0xe5, 0x94, 0x78, 0x11}

	const step = 60 * time.Millisecond
	const standbyKeepaliveTicks = 20 // 1.2s DTX/SID keepalive while idle/muted to prevent user_invisible kick
	const srIntervalTicks = 25       // 1.5s synchronized RTCP Sender Report + SDES

	nextTick := time.Now().Add(step)
	timer := time.NewTimer(step)
	defer timer.Stop()

	for {
		select {
		case <-sc.ctx.Done():
			return
		case <-timer.C:
		}

		now := time.Now()
		nextTick = nextTick.Add(step)
		if now.Sub(nextTick) > 3*step {
			// Resync deadline if process ever suspended >180 ms so we never burst-flood the SFU.
			nextTick = now.Add(step)
		}
		wait := nextTick.Sub(now)
		if wait < time.Millisecond {
			wait = time.Millisecond
		}
		timer.Reset(wait)

		slot := sc.activeSlot.Load()
		keys := sc.activeKeys.Load()
		if keys == nil || slot == nil {
			inSilence = true
			continue
		}

		var durationMs uint16 = 60
		var wirePayload []byte
		marker := false
		hasExt := false
		var extWord uint32
		shouldSend := true

		if sc.muted.Load() {
			// Keep the SSRC & RTP timeline alive while muted via 1.2s DTX/SID keepalives (like zapo).
			inSilence = true
			standbyTicks++
			if standbyTicks >= standbyKeepaliveTicks {
				standbyTicks = 0
				wirePayload = sidPayload
				marker = false
				hasExt = true
				extWord = protocol.WhatsAppRTPExtensionDTXWord
			} else {
				shouldSend = false
			}
		} else {
			select {
			case frame := <-sc.ringCh:
				emptyTicks = 0
				standbyTicks = 0
				if frame.durationMs > 0 {
					durationMs = frame.durationMs
				}
				hadAudio = true
				sc.audioFramesSent.Add(1)
				if len(frame.payload) == 1 && frame.payload[0] == protocol.MLowSIDByte {
					wirePayload = sidPayload
					marker = false
					hasExt = true
					extWord = protocol.WhatsAppRTPExtensionDTXWord
					inSilence = true
				} else if protocol.IsNativeMLowPayload(frame.payload) {
					wirePayload = frame.payload
					marker = inSilence
					hasExt = false
					inSilence = false
				} else {
					esc, isDTX, pErr := protocol.PacketizeOpusForMLow(frame.payload)
					if pErr != nil {
						wirePayload = silentSMPL
						isDTX = false
					} else {
						wirePayload = esc
					}
					if isDTX {
						marker = false
						hasExt = true
						extWord = protocol.WhatsAppRTPExtensionDTXWord
						inSilence = true
					} else {
						marker = inSilence
						hasExt = false
						inSilence = false
					}
				}
			default:
				if hadAudio {
					emptyTicks++
					if emptyTicks == 1 {
						sc.underruns.Add(1)
					}
					if emptyTicks <= 5 {
						wirePayload = silentSMPL
						marker = false
						hasExt = false
						inSilence = false
					} else if emptyTicks <= 9 {
						wirePayload = sidPayload
						marker = false
						hasExt = true
						extWord = protocol.WhatsAppRTPExtensionDTXWord
						inSilence = true
					} else {
						// Standby keepalive: send lightweight 1B MLow SID every 1.2s so peers never flag user_invisible.
						inSilence = true
						standbyTicks++
						if standbyTicks >= standbyKeepaliveTicks {
							standbyTicks = 0
							wirePayload = sidPayload
							marker = false
							hasExt = true
							extWord = protocol.WhatsAppRTPExtensionDTXWord
						} else {
							shouldSend = false
						}
					}
				} else if warmupSent < 5 {
					wirePayload = sidPayload
					marker = false
					hasExt = true
					extWord = protocol.WhatsAppRTPExtensionDTXWord
					inSilence = true
					warmupSent++
				} else {
					// Standby before first song (e.g. !pc join): keep SSRC alive via 1.2s SID keepalive.
					inSilence = true
					standbyTicks++
					if standbyTicks >= standbyKeepaliveTicks {
						standbyTicks = 0
						wirePayload = sidPayload
						marker = false
						hasExt = true
						extWord = protocol.WhatsAppRTPExtensionDTXWord
					} else {
						shouldSend = false
					}
				}
			}
		}

		ticksSinceSR++

		if shouldSend {
			sc.sessionMu.RLock()
			ssrc := sc.streamPlan.AudioSSRC
			tagLen := sc.warpMITagLen
			sc.sessionMu.RUnlock()

			pkt, err := protocol.ProtectAudioRTPPacketWithExt(
				keys,
				ssrc,
				seq,
				timestamp,
				roc,
				wirePayload,
				protocol.RTPPayloadTypeWhatsAppAudio,
				tagLen,
				marker,
				hasExt,
				extWord,
			)
			if err != nil {
				sc.packetsDropped.Add(1)
			} else if sendErr := slot.SendRTP(pkt); sendErr != nil {
				sc.packetsDropped.Add(1)
			} else {
				sc.packetsSent.Add(1)
				sc.audioOctetsSent.Add(uint64(len(wirePayload)))
				sc.lastRTPTimestamp.Store(timestamp)
			}

			nextSeq := seq + 1
			if nextSeq == 0 {
				roc++
			}
			seq = nextSeq

			if ticksSinceSR >= srIntervalTicks {
				ticksSinceSR = 0
				sc.sendSyncSenderReport(slot, now.UnixMilli(), timestamp)
			}
		} else if ticksSinceSR >= srIntervalTicks*2 {
			ticksSinceSR = 0
			sc.sendSyncSenderReport(slot, now.UnixMilli(), timestamp)
		}

		// Always advance the 16 kHz RTP timeline monotonically on every 60 ms tick so silence/standby
		// gaps preserve exact wall-clock sync for peer NetEQ jitter buffers.
		timestamp += uint32(durationMs) * 16
	}
}

func (sc *sidecarController) statsLoop() {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	var lastSent uint64
	var lastDropped uint64
	var lastRecv uint64
	var tickCount int

	for {
		select {
		case <-sc.ctx.Done():
			return
		case <-ticker.C:
			tickCount++
			sent := sc.packetsSent.Load()
			dropped := sc.packetsDropped.Load()
			recv := sc.packetsReceived.Load()
			if sent == lastSent && dropped == lastDropped && recv == lastRecv && tickCount%4 != 0 {
				continue
			}
			lastSent = sent
			lastDropped = dropped
			lastRecv = recv
			activeLabel := ""
			activeTransport := ""
			if slot := sc.activeSlot.Load(); slot != nil {
				activeLabel = slot.EndpointLabel()
				activeTransport = slot.TransportMode()
			}
			sc.emit(map[string]any{
				"evt":             "stats",
				"packetsSent":     sent,
				"audioFramesSent": sc.audioFramesSent.Load(),
				"packetsDropped":  dropped,
				"packetsReceived": recv,
				"underruns":       sc.underruns.Load(),
				"activeRelay":     activeLabel,
				"activeTransport": activeTransport,
			})
		}
	}
}

func (sc *sidecarController) handleCommand(cmd commandInput) {
	switch cmd.Cmd {
	case "init_session":
		tagLen := cmd.WarpMITagLen
		if tagLen < 1 || tagLen > 20 {
			tagLen = protocol.DefaultWarpMITagLen
		}
		plan := protocol.DeriveLocalStreamPlan(cmd.CallID, cmd.SelfLid)
		cname := protocol.BuildWhatsAppRTCPCNAME()
		var epochRaw []byte
		if cmd.EpochKeyB64 != "" {
			if decoded, err := base64.StdEncoding.DecodeString(cmd.EpochKeyB64); err == nil && len(decoded) >= 32 {
				epochRaw = append([]byte(nil), decoded[:32]...)
			}
		}
		sc.sessionMu.Lock()
		sc.callID = cmd.CallID
		sc.selfLid = cmd.SelfLid
		sc.warpMITagLen = tagLen
		sc.streamPlan = plan
		sc.rtcpCname = cname
		if len(epochRaw) >= 32 {
			sc.lastEpochRaw = epochRaw
		} else if len(sc.lastEpochRaw) >= 32 {
			epochRaw = append([]byte(nil), sc.lastEpochRaw...)
		}
		sc.sessionMu.Unlock()

		if len(epochRaw) >= 32 && cmd.SelfLid != "" {
			if keys, kErr := protocol.DeriveE2ESRTPKeys(epochRaw, cmd.SelfLid); kErr == nil {
				sc.activeKeys.Store(keys)
			}
			if rtcpKeys, rErr := protocol.DeriveSRTCPKeys(epochRaw, cmd.SelfLid); rErr == nil {
				sc.activeSRTCPKeys.Store(rtcpKeys)
			}
		}

	case "set_epoch_key":
		epochRaw, err := base64.StdEncoding.DecodeString(cmd.KeyB64)
		if err != nil || len(epochRaw) < 32 {
			return
		}
		sc.sessionMu.Lock()
		sc.lastEpochRaw = append([]byte(nil), epochRaw[:32]...)
		selfLid := sc.selfLid
		sc.sessionMu.Unlock()
		if selfLid == "" {
			return
		}
		if keys, kErr := protocol.DeriveE2ESRTPKeys(epochRaw, selfLid); kErr == nil {
			sc.activeKeys.Store(keys)
		}
		if rtcpKeys, rErr := protocol.DeriveSRTCPKeys(epochRaw, selfLid); rErr == nil {
			sc.activeSRTCPKeys.Store(rtcpKeys)
		}

	case "clear_audio":
		for {
			select {
			case <-sc.ringCh:
			default:
				return
			}
		}

	case "set_muted":
		sc.muted.Store(cmd.Muted)

	case "connect_relay":
		slotName := cmd.Slot
		if slotName == "" {
			slotName = "primary"
		}
		endpoints := make([]relay.EndpointSpec, 0, len(cmd.Endpoints))
		for _, ep := range cmd.Endpoints {
			tok, _ := base64.StdEncoding.DecodeString(ep.TokenB64)
			authTok, _ := base64.StdEncoding.DecodeString(ep.AuthTokenB64)
			endpoints = append(endpoints, relay.EndpointSpec{
				IP:         ep.IP,
				Port:       ep.Port,
				IsIPv6:     ep.IsIPv6,
				RelayName:  ep.RelayName,
				RelayToken: tok,
				AuthToken:  authTok,
			})
		}
		integrityKey, _ := base64.StdEncoding.DecodeString(cmd.KeyB64)
		sc.sessionMu.Lock()
		plan := sc.streamPlan
		initialPIDs := append([]int(nil), cmd.ParticipantPIDs...)
		if len(initialPIDs) > 0 || !sc.hasPIDSnapshot {
			sc.participantPIDs = append([]int(nil), initialPIDs...)
			sc.hasPIDSnapshot = true
		} else {
			initialPIDs = append([]int(nil), sc.participantPIDs...)
		}
		sc.sessionMu.Unlock()

		cfg := relay.ConnectConfig{
			Slot:              slotName,
			TxID:              cmd.TxID,
			Endpoints:         endpoints,
			IntegrityKey:      integrityKey,
			ICEPwd:            cmd.ICEPwd,
			SelfPID:           cmd.SelfPID,
			ParticipantPIDs:   initialPIDs,
			StreamPlan:        plan,
			PinnedFingerprint: cmd.PinnedFingerprint,
			PreferRawUDP:      cmd.PreferRawUDP,
		}

		go func() {
			var stRef *relay.SlotTransport
			st, err := relay.DialAndAllocate(sc.ctx, cfg, relay.EventCallbacks{
				OnAnswered: func(slot string, txID int, relayName, ip string, port int, rttMs int64) {
					sc.emit(map[string]any{
						"evt":       "relay_answered",
						"slot":      slot,
						"txId":      txID,
						"relayName": relayName,
						"ip":        ip,
						"port":      port,
						"rttMs":     rttMs,
					})
				},
				OnPeerMedia: func(_ string) {
					sc.packetsReceived.Add(1)
				},
				OnClosed: func(_ string, reason string) {
					if stRef == nil {
						return
					}
					sc.slotsMu.Lock()
					for k, cur := range sc.slots {
						if cur == stRef {
							delete(sc.slots, k)
						}
					}
					wasActive := sc.activeSlot.CompareAndSwap(stRef, nil)
					var failback *relay.SlotTransport
					if wasActive && sc.drainingSlot != nil && sc.drainingSlot != stRef && sc.drainingSlot.IsHealthy() {
						failback = sc.drainingSlot
						sc.drainingSlot = nil
						if sc.drainingTimer != nil {
							sc.drainingTimer.Stop()
							sc.drainingTimer = nil
						}
						sc.activeSlot.Store(failback)
						sc.slots["primary"] = failback
					}
					sc.slotsMu.Unlock()
					if failback != nil {
						ip, port, tx, _ := failback.Info()
						sc.emit(map[string]any{
							"evt":       "relay_failback",
							"txId":      tx,
							"ip":        ip,
							"port":      port,
							"transport": failback.TransportMode(),
						})
						return
					}
					if wasActive && sc.ctx.Err() == nil {
						sc.emit(map[string]any{
							"evt":    "relay_error",
							"slot":   "primary",
							"txId":   cmd.TxID,
							"code":   0,
							"reason": reason,
						})
					}
				},
			})
			stRef = st
			if err != nil {
				if sc.ctx.Err() != nil {
					return
				}
				code := 0
				reason := err.Error()
				var re *relay.RelayError
				if errors.As(err, &re) {
					code = re.Code
					reason = re.Reason
				}
				sc.emit(map[string]any{
					"evt":    "relay_error",
					"slot":   slotName,
					"txId":   cmd.TxID,
					"code":   code,
					"reason": reason,
				})
				return
			}

			var oldToClose *relay.SlotTransport
			sc.slotsMu.Lock()
			if sc.ctx.Err() != nil {
				sc.slotsMu.Unlock()
				st.Close("session_stopped")
				return
			}
			prev := sc.slots[slotName]
			sc.slots[slotName] = st
			if slotName == "primary" {
				sc.activeSlot.Store(st)
				if prev != nil && prev != st {
					oldToClose = prev
				}
			} else if prev != nil && prev != st {
				oldToClose = prev
			}
			sc.slotsMu.Unlock()

			if oldToClose != nil {
				oldToClose.Close("replaced_same_slot")
			}

			// Re-sync with latest authoritative PIDs in case a group_update arrived mid-dial.
			sc.sessionMu.RLock()
			hasSnap := sc.hasPIDSnapshot
			latestPIDs := append([]int(nil), sc.participantPIDs...)
			sc.sessionMu.RUnlock()
			if hasSnap {
				st.RefreshAllocate(latestPIDs)
			}

			ip, port, tx, rttMs := st.Info()
			sc.emit(map[string]any{
				"evt":       "relay_allocated",
				"slot":      slotName,
				"txId":      tx,
				"ip":        ip,
				"port":      port,
				"rttMs":     rttMs,
				"transport": st.TransportMode(),
			})
		}()

	case "switch_relay_atomic":
		fromSlot := cmd.FromSlot
		if fromSlot == "" {
			fromSlot = "primary"
		}
		toSlot := cmd.ToSlot
		if toSlot == "" {
			toSlot = "standby"
		}

		sc.slotsMu.Lock()
		next := sc.slots[toSlot]
		if next == nil {
			sc.slotsMu.Unlock()
			sc.emit(map[string]any{
				"evt":    "relay_error",
				"slot":   toSlot,
				"txId":   cmd.TxID,
				"code":   404,
				"reason": "standby_slot_not_ready",
			})
			return
		}
		old := sc.slots[fromSlot]
		sc.activeSlot.Store(next)
		sc.slots[fromSlot] = next
		delete(sc.slots, toSlot)
		var prevDraining *relay.SlotTransport
		if old != nil && old != next {
			prevDraining = sc.drainingSlot
			if sc.drainingTimer != nil {
				sc.drainingTimer.Stop()
				sc.drainingTimer = nil
			}
			sc.drainingSlot = old
			sc.drainingTimer = time.AfterFunc(10*time.Second, func() {
				sc.slotsMu.Lock()
				var toClose *relay.SlotTransport
				if sc.drainingSlot == old {
					toClose = old
					sc.drainingSlot = nil
					sc.drainingTimer = nil
				}
				sc.slotsMu.Unlock()
				if toClose != nil {
					toClose.Close("draining_retired")
				}
			})
		}
		sc.slotsMu.Unlock()

		sc.sessionMu.RLock()
		hasSnap := sc.hasPIDSnapshot
		latestPIDs := append([]int(nil), sc.participantPIDs...)
		sc.sessionMu.RUnlock()
		if hasSnap {
			next.RefreshAllocate(latestPIDs)
		}

		ip, port, tx, _ := next.Info()
		sc.emit(map[string]any{
			"evt":       "relay_switched",
			"txId":      tx,
			"ip":        ip,
			"port":      port,
			"transport": next.TransportMode(),
		})

		if prevDraining != nil && prevDraining != next && prevDraining != old {
			go prevDraining.Close("draining_replaced")
		}

	case "refresh_allocate":
		sc.sessionMu.Lock()
		sc.participantPIDs = append([]int(nil), cmd.ParticipantPIDs...)
		sc.hasPIDSnapshot = true
		sc.sessionMu.Unlock()

		targets := make([]*relay.SlotTransport, 0, 3)
		seen := make(map[*relay.SlotTransport]struct{}, 3)
		sc.slotsMu.Lock()
		for _, st := range sc.slots {
			if st != nil {
				seen[st] = struct{}{}
				targets = append(targets, st)
			}
		}
		sc.slotsMu.Unlock()
		if active := sc.activeSlot.Load(); active != nil {
			if _, ok := seen[active]; !ok {
				targets = append(targets, active)
			}
		}
		for _, st := range targets {
			st.RefreshAllocate(cmd.ParticipantPIDs)
		}

	case "reregister_relay":
		var relayTok []byte
		if cmd.RelayTokenB64 != "" {
			relayTok, _ = base64.StdEncoding.DecodeString(cmd.RelayTokenB64)
		}
		var integrityKey []byte
		if cmd.KeyB64 != "" {
			integrityKey, _ = base64.StdEncoding.DecodeString(cmd.KeyB64)
		}
		var pids []int
		if cmd.ParticipantPIDs != nil {
			pids = append([]int(nil), cmd.ParticipantPIDs...)
			sc.sessionMu.Lock()
			sc.participantPIDs = append([]int(nil), pids...)
			sc.hasPIDSnapshot = true
			sc.sessionMu.Unlock()
		}
		slotName := cmd.Slot
		if slotName == "" {
			slotName = "primary"
		}
		sc.slotsMu.Lock()
		target := sc.slots[slotName]
		sc.slotsMu.Unlock()
		if target == nil {
			target = sc.activeSlot.Load()
		}
		if target != nil && target.ReregisterInPlace(relayTok, integrityKey, pids) {
			ip, port, tx, _ := target.Info()
			sc.emit(map[string]any{
				"evt":       "relay_reregistered",
				"slot":      slotName,
				"txId":      tx,
				"ip":        ip,
				"port":      port,
				"transport": target.TransportMode(),
			})
		}

	case "stop_session":
		reason := cmd.Reason
		if reason == "" {
			reason = "hangup"
		}
		sc.stop(reason)
	}
}

func (sc *sidecarController) stop(reason string) {
	sc.stopOnce.Do(func() {
		sc.stopReason = reason
		sc.cancel()
		_ = sc.listener.Close()

		sc.slotsMu.Lock()
		toClose := make([]*relay.SlotTransport, 0, len(sc.slots)+1)
		for k, st := range sc.slots {
			if st != nil {
				toClose = append(toClose, st)
			}
			delete(sc.slots, k)
		}
		if sc.drainingTimer != nil {
			sc.drainingTimer.Stop()
			sc.drainingTimer = nil
		}
		if sc.drainingSlot != nil {
			toClose = append(toClose, sc.drainingSlot)
			sc.drainingSlot = nil
		}
		sc.activeSlot.Store(nil)
		sc.slotsMu.Unlock()

		for _, st := range toClose {
			st.Close(reason)
		}
		sc.emit(map[string]any{
			"evt":    "closed",
			"reason": reason,
		})
	})
}

func main() {
	for _, arg := range os.Args[1:] {
		if arg == "--kat" {
			os.Exit(runKAT())
		}
	}

	restoreTimer := enableHighResTimer()
	defer restoreTimer()

	sc, err := newSidecarController()
	if err != nil {
		fmt.Fprintf(os.Stderr, "voip-core init error: %v\n", err)
		os.Exit(1)
	}

	go sc.acceptAudioLoop()
	go sc.audioPacerLoop()
	go sc.statsLoop()

	tcpAddr := sc.listener.Addr().(*net.TCPAddr)
	sc.emit(map[string]any{
		"evt":       "ready",
		"audioPort": tcpAddr.Port,
		"authToken": hex.EncodeToString(sc.audioAuth),
	})

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var cmd commandInput
		if err := json.Unmarshal(line, &cmd); err != nil {
			continue
		}
		sc.handleCommand(cmd)
		if sc.ctx.Err() != nil {
			return
		}
	}
	sc.stop("stdin_eof")
}
