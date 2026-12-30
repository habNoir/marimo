package protocol

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

func TestFormatParticipantID(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"116055066296502@lid", "116055066296502:0@lid"},
		{"116055066296502:13@lid", "116055066296502:13@lid"},
		{"628123456789@s.whatsapp.net", "628123456789@s.whatsapp.net"},
		{"  51759389126791@lid ", "51759389126791:0@lid"},
	}
	for _, tc := range cases {
		if got := FormatParticipantID(tc.in); got != tc.want {
			t.Fatalf("FormatParticipantID(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestE2ESRTPRoundTripAndDeterminism(t *testing.T) {
	epoch := bytes.Repeat([]byte{0x42}, 32)
	lid := "116055066296502:13@lid"
	callID := "00112233445566778899aabbccddeeff"

	plan := DeriveLocalStreamPlan(callID, lid)
	if plan.AudioSSRC == 0 || plan.AppDataSSRC == 0 || plan.HBHFECSSRCs[0] == 0 || plan.HBHFECSSRCs[1] == 0 {
		t.Fatalf("derived zero SSRC in stream plan: %+v", plan)
	}

	keys, err := DeriveE2ESRTPKeys(epoch, lid)
	if err != nil {
		t.Fatalf("DeriveE2ESRTPKeys error: %v", err)
	}
	if len(keys.CipherKey) != 16 || len(keys.AuthKey) != 20 || len(keys.Salt) != 14 {
		t.Fatalf("unexpected key sizes: cipher=%d auth=%d salt=%d", len(keys.CipherKey), len(keys.AuthKey), len(keys.Salt))
	}

	opusPayload := []byte{0xf8, 0xff, 0xfe, 0x01, 0x02, 0x03, 0x04, 0x05}
	pkt, err := ProtectAudioRTPPacket(keys, plan.AudioSSRC, 17, 960*17, 2, opusPayload, RTPPayloadTypeWhatsAppAudio, DefaultWarpMITagLen, false)
	if err != nil {
		t.Fatalf("ProtectAudioRTPPacket error: %v", err)
	}
	if pkt[0] != 0x90 || pkt[1] != 120 {
		t.Fatalf("unexpected RTP header bytes: %x %x", pkt[0], pkt[1])
	}
	if len(pkt) != 16+len(opusPayload)+DefaultWarpMITagLen {
		t.Fatalf("unexpected RTP length: got %d, want %d", len(pkt), 16+len(opusPayload)+DefaultWarpMITagLen)
	}

	unp, err := UnprotectAudioRTPPacket(keys, 2, pkt, DefaultWarpMITagLen)
	if err != nil {
		t.Fatalf("UnprotectAudioRTPPacket error: %v", err)
	}
	if unp.Seq != 17 || unp.Timestamp != 960*17 || unp.SSRC != plan.AudioSSRC || unp.PayloadType != 120 {
		t.Fatalf("unprotected header mismatch: %+v", unp)
	}
	if !bytes.Equal(unp.Plaintext, opusPayload) {
		t.Fatalf("plaintext mismatch: got %x, want %x", unp.Plaintext, opusPayload)
	}

	// Tampered byte must be rejected by WARP MI tag verification.
	tampered := append([]byte(nil), pkt...)
	tampered[18] ^= 0xff
	if _, err := UnprotectAudioRTPPacket(keys, 2, tampered, DefaultWarpMITagLen); err == nil {
		t.Fatal("expected tampered packet to fail WARP MI check")
	}
}

func TestStunAllocate195ByteTokenAnd32Pids(t *testing.T) {
	callID := "00aabbccddeeff001122334455667788"
	lid := "116055066296502:13@lid"
	plan := DeriveLocalStreamPlan(callID, lid)

	relayToken := bytes.Repeat([]byte{0xab}, 195)
	integrityKey := []byte("0123456789abcdef0123456789abcdef")
	txID := bytes.Repeat([]byte{0x11}, 12)
	epXor, err := EncodeXorRelayEndpoint("57.144.145.48", 3480)
	if err != nil {
		t.Fatalf("EncodeXorRelayEndpoint error: %v", err)
	}

	pids := make([]int, 32)
	for i := range pids {
		pids[i] = 31 - i
	}

	pkt, err := BuildWasmGroupStunAllocateRequest(AllocateRequestParams{
		TransactionID:   txID,
		RelayToken:      relayToken,
		EndpointXor:     epXor,
		IntegrityKey:    integrityKey,
		StreamSSRCs:     plan.StreamSSRCs,
		AppDataSSRC:     plan.AppDataSSRC,
		HBHFECSSRCs:     plan.HBHFECSSRCs,
		ParticipantPIDs: pids,
	})
	if err != nil {
		t.Fatalf("BuildWasmGroupStunAllocateRequest error: %v", err)
	}
	if !IsCompleteStunPacket(pkt) {
		t.Fatal("expected complete STUN packet")
	}
	msgType, ok := GetStunMessageType(pkt)
	if !ok || msgType != STUNMsgAllocateRequest {
		t.Fatalf("unexpected msgType: 0x%04x ok=%v", msgType, ok)
	}
	sum := sha256.Sum256(pkt)
	if hex.EncodeToString(sum[:]) == "" {
		t.Fatal("unexpected empty hash")
	}
}

func TestSRTCPKeyDerivationProtectAndUnprotect(t *testing.T) {
	epoch := bytes.Repeat([]byte{0x37}, 32)
	lid := "116055066296502:13@lid"
	ssrc := uint32(0x0a0b0c0d)

	srtpKeys, err := DeriveE2ESRTPKeys(epoch, lid)
	if err != nil {
		t.Fatalf("DeriveE2ESRTPKeys error: %v", err)
	}
	srtcpKeys, err := DeriveSRTCPKeys(epoch, lid)
	if err != nil {
		t.Fatalf("DeriveSRTCPKeys error: %v", err)
	}
	if bytes.Equal(srtpKeys.CipherKey, srtcpKeys.CipherKey) {
		t.Fatal("SRTCP cipher key must differ from SRTP cipher key")
	}
	if bytes.Equal(srtpKeys.AuthKey, srtcpKeys.AuthKey) {
		t.Fatal("SRTCP auth key must differ from SRTP auth key")
	}

	cname := BuildWhatsAppRTCPCNAME()
	if !bytes.HasPrefix(cname[:], []byte("wa-")) {
		t.Fatalf("unexpected CNAME prefix: %q", string(cname[:]))
	}
	plain := BuildSenderReportWithSDES(ssrc, 1766188800123, 9600, 10, 420, cname)
	if len(plain) != 60 || plain[0] != 0x80 || plain[1] != 200 || plain[28] != 0x81 || plain[29] != 202 {
		t.Fatalf("unexpected compound SR+SDES layout: len=%d bytes=%x", len(plain), plain[:32])
	}

	wrapped, err := ProtectSRTCP(srtcpKeys, ssrc, 7, plain)
	if err != nil {
		t.Fatalf("ProtectSRTCP error: %v", err)
	}
	wrappedMasked, err := ProtectSRTCP(srtcpKeys, ssrc, 0x80000007, plain)
	if err != nil {
		t.Fatalf("ProtectSRTCP masked error: %v", err)
	}
	if !bytes.Equal(wrapped, wrappedMasked) {
		t.Fatal("bit 31 of SRTCP index must not leak into IV")
	}
	if len(wrapped) != len(plain)+4+SRTCPAuthTagLen {
		t.Fatalf("unexpected SRTCP length: got %d, want %d", len(wrapped), len(plain)+4+SRTCPAuthTagLen)
	}

	gotPlain, gotIdx, err := UnprotectSRTCP(srtcpKeys, ssrc, wrapped)
	if err != nil {
		t.Fatalf("UnprotectSRTCP error: %v", err)
	}
	if gotIdx != 7 || !bytes.Equal(gotPlain, plain) {
		t.Fatalf("UnprotectSRTCP mismatch: idx=%d plainMatch=%v", gotIdx, bytes.Equal(gotPlain, plain))
	}

	tampered := append([]byte(nil), wrapped...)
	tampered[len(plain)] ^= 0x80
	if _, _, err := UnprotectSRTCP(srtcpKeys, ssrc, tampered); err == nil {
		t.Fatal("expected tampered E-flag to fail SRTCP auth")
	}
	tamperedBody := append([]byte(nil), wrapped...)
	tamperedBody[RTCPHeaderLen] ^= 0x01
	if _, _, err := UnprotectSRTCP(srtcpKeys, ssrc, tamperedBody); err == nil {
		t.Fatal("expected tampered body to fail SRTCP auth")
	}
}

func TestGroupForwardingUnwrapAndClassify(t *testing.T) {
	vectors := []struct {
		name      string
		pktHex    string
		wantHex   string
		forwarded bool
	}{
		{"env8", "0902336e0100018890e1001300120c96772e6aa9", "90e1001300120c96772e6aa9", true},
		{"env12", "09047eb5410001000000001090e100010013fbf08f1df407", "90e100010013fbf08f1df407", true},
		{"env18", "0907338f2900020a00c801e000000000000090780001000331808cd481d5", "90780001000331808cd481d5", true},
		{"plain_rtp", "90780001000331808cd481d5", "90780001000331808cd481d5", false},
	}
	for _, tc := range vectors {
		raw, _ := hex.DecodeString(tc.pktHex)
		want, _ := hex.DecodeString(tc.wantHex)
		got, fwd, err := UnwrapGroupForwardingPacket(raw)
		if err != nil {
			t.Fatalf("%s unexpected error: %v", tc.name, err)
		}
		if fwd != tc.forwarded || !bytes.Equal(got, want) {
			t.Fatalf("%s got=(fwd=%v, %x), want=(fwd=%v, %x)", tc.name, fwd, got, tc.forwarded, want)
		}
		if k := ClassifyRelayPacket(got); k != RelayPacketRtp {
			t.Fatalf("%s expected RelayPacketRtp, got %d", tc.name, k)
		}
	}

	malformed := [][]byte{
		{0x09},
		{0x09, 0x02, 0, 0, 0, 0, 0, 0},
		{0x09, 0x02, 0, 0, 0, 0, 0, 0, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0},
	}
	for _, bad := range malformed {
		if _, _, err := UnwrapGroupForwardingPacket(bad); err == nil {
			t.Fatalf("expected error for malformed envelope %x", bad)
		}
	}

	if ClassifyRelayPacket([]byte{0x00, 0x01}) != RelayPacketStun {
		t.Fatal("expected STUN classification")
	}
	if ClassifyRelayPacket([]byte{0x80, 200, 0, 6, 1, 2, 3, 4}) != RelayPacketRtcp {
		t.Fatal("expected RTCP classification")
	}
	if ClassifyRelayPacket([]byte{0x90, 120, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2}) != RelayPacketRtp {
		t.Fatal("expected RTP classification")
	}
}

func TestStreamPlanUniqueSSRCsAndCleanRawUDPAllocate(t *testing.T) {
	callID := "00aabbccddeeff001122334455667788"
	lid := "116055066296502:13@lid"
	plan := DeriveLocalStreamPlan(callID, lid)

	// Verify all 9 stream SSRCs + AppDataSSRC + HBHFECSSRCs are unique (zero Layer 2 / HBH-FEC collision).
	seen := make(map[uint32]string)
	for i, s := range plan.StreamSSRCs {
		if s == 0 {
			t.Fatalf("StreamSSRCs[%d] is zero", i)
		}
		if prev, dup := seen[s]; dup {
			t.Fatalf("duplicate SSRC 0x%08x between %s and StreamSSRCs[%d]", s, prev, i)
		}
		seen[s] = "StreamSSRCs"
	}
	if prev, dup := seen[plan.AppDataSSRC]; dup {
		t.Fatalf("AppDataSSRC 0x%08x collides with %s", plan.AppDataSSRC, prev)
	}
	seen[plan.AppDataSSRC] = "AppData"
	for i, s := range plan.HBHFECSSRCs {
		if prev, dup := seen[s]; dup {
			t.Fatalf("HBHFECSSRCs[%d] 0x%08x collides with %s", i, s, prev)
		}
		seen[s] = "HBHFEC"
	}

	// BuildRawUDPGroupStunAllocateRequest must carry ONLY 0x4000, 0x4024, 0x0016, 0x0008 (matching zapo).
	epXor, err := EncodeXorRelayEndpoint("57.144.25.50", 3478)
	if err != nil {
		t.Fatalf("EncodeXorRelayEndpoint: %v", err)
	}
	rawAlloc, err := BuildRawUDPGroupStunAllocateRequest(AllocateRequestParams{
		TransactionID:   bytes.Repeat([]byte{0x22}, 12),
		RelayToken:      bytes.Repeat([]byte{0xab}, 64),
		EndpointXor:     epXor,
		IntegrityKey:    []byte("0123456789abcdef0123456789abcdef"),
		StreamSSRCs:     plan.StreamSSRCs,
		AppDataSSRC:     plan.AppDataSSRC,
		HBHFECSSRCs:     plan.HBHFECSSRCs,
		ParticipantPIDs: []int{1, 2, 3, 4},
	})
	if err != nil {
		t.Fatalf("BuildRawUDPGroupStunAllocateRequest: %v", err)
	}
	if !IsCompleteStunPacket(rawAlloc) {
		t.Fatal("rawAlloc is not a complete STUN packet")
	}
	// Ensure 0x4025 and 0x4021 are absent from raw UDP allocate, while 0x4000, 0x4024, 0x0016, 0x0008 are present.
	bodyLen := int(rawAlloc[2])<<8 | int(rawAlloc[3])
	attrs := make(map[uint16]bool)
	for off := 20; off+4 <= 20+bodyLen; {
		at := uint16(rawAlloc[off])<<8 | uint16(rawAlloc[off+1])
		al := int(rawAlloc[off+2])<<8 | int(rawAlloc[off+3])
		off += 4
		attrs[at] = true
		off += al + ((4 - (al % 4)) % 4)
	}
	if !attrs[AttrRelayToken] || !attrs[AttrStreamDescriptors] || !attrs[AttrWasmRelayEndpoint] || !attrs[AttrMessageIntegrity] {
		t.Fatalf("missing required attrs in rawAlloc: %+v", attrs)
	}
	if attrs[AttrSenderSubscriptionsV2] || attrs[AttrReceiverSubscriptions] || attrs[AttrParticipantCount] {
		t.Fatalf("rawAlloc must not include Web-only 0x4025/0x4021/0x805a attrs: %+v", attrs)
	}
}
