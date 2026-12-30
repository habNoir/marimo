package protocol

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestPacketizeOpusForMLowRoundTripAndPacking(t *testing.T) {
	// Code 3: CELT WB 20ms mono, 3 frames (0xbb 0x83 ...) -> 0xdd 0x83 ...
	code3 := []byte{0xbb, 0x83, 0x10, 0x10, 0xaa, 0xbb, 0xcc}
	esc, isDTX, err := PacketizeOpusForMLow(code3)
	if err != nil || isDTX {
		t.Fatalf("code3 packetize failed: isDTX=%v err=%v", isDTX, err)
	}
	if esc[0] != 0xdd || esc[1] != 0x83 {
		t.Fatalf("expected 0xdd 0x83, got 0x%02x 0x%02x", esc[0], esc[1])
	}
	restored, err := DepacketizeOpusFromMLow(esc)
	if err != nil || !bytes.Equal(restored, code3) {
		t.Fatalf("code3 round-trip mismatch: got %x want %x err=%v", restored, code3, err)
	}

	// Code 3 Fullband: CELT FB 20ms mono, 3 frames (config=31 -> 0xfb 0x83 ...) -> 0xfd 0x83 ...
	code3FB := []byte{0xfb, 0x83, 0x10, 0x10, 0xaa, 0xbb, 0xcc}
	escFB, isDTX, err := PacketizeOpusForMLow(code3FB)
	if err != nil || isDTX {
		t.Fatalf("code3FB packetize failed: isDTX=%v err=%v", isDTX, err)
	}
	if escFB[0] != 0xfd || escFB[1] != 0x83 {
		t.Fatalf("expected 0xfd 0x83, got 0x%02x 0x%02x", escFB[0], escFB[1])
	}
	restoredFB, err := DepacketizeOpusFromMLow(escFB)
	if err != nil || !bytes.Equal(restoredFB, code3FB) {
		t.Fatalf("code3FB round-trip mismatch: got %x want %x err=%v", restoredFB, code3FB, err)
	}

	// Code 0: single frame CELT WB 20ms mono (config=23 -> 0xb8 -> 0xdc)
	code0 := []byte{0xb8, 0x11, 0x22, 0x33}
	esc0, isDTX, err := PacketizeOpusForMLow(code0)
	if err != nil || isDTX || esc0[0] != 0xdc || !bytes.Equal(esc0[1:], code0[1:]) {
		t.Fatalf("code0 failed: esc=%x isDTX=%v err=%v", esc0, isDTX, err)
	}
	rest0, err := DepacketizeOpusFromMLow(esc0)
	if err != nil || !bytes.Equal(rest0, code0) {
		t.Fatalf("code0 round-trip mismatch: got %x want %x err=%v", rest0, code0, err)
	}

	// Code 1: 2 equal frames (inserts 0x02 descriptor byte, sets multi bit -> 0xdd)
	code1 := []byte{0xb9, 0x11, 0x22, 0x33, 0x44}
	esc1, isDTX, err := PacketizeOpusForMLow(code1)
	if err != nil || isDTX || !bytes.Equal(esc1, []byte{0xdd, 0x02, 0x11, 0x22, 0x33, 0x44}) {
		t.Fatalf("code1 failed: esc=%x isDTX=%v err=%v", esc1, isDTX, err)
	}

	// Code 2: 2 VBR frames (inserts 0x82 descriptor byte, sets multi bit -> 0xdd)
	code2 := []byte{0xba, 0x02, 0x11, 0x22, 0x33}
	esc2, isDTX, err := PacketizeOpusForMLow(code2)
	if err != nil || isDTX || !bytes.Equal(esc2, []byte{0xdd, 0x82, 0x02, 0x11, 0x22, 0x33}) {
		t.Fatalf("code2 failed: esc=%x isDTX=%v err=%v", esc2, isDTX, err)
	}

	// DTX (<=2 bytes)
	for _, dtxIn := range [][]byte{{0xb8}, {0xb8, 0x00}} {
		out, dtx, err := PacketizeOpusForMLow(dtxIn)
		if err != nil || !dtx || !bytes.Equal(out, []byte{MLowSIDByte}) {
			t.Fatalf("DTX %x failed: out=%x dtx=%v err=%v", dtxIn, out, dtx, err)
		}
	}

	// Canonical CELT silence in CBR and VBR code 3
	cbrSilence := []byte{0xbb, 0x03, 0xff, 0xfe, 0xff, 0xfe, 0xff, 0xfe}
	if out, dtx, err := PacketizeOpusForMLow(cbrSilence); err != nil || !dtx || !bytes.Equal(out, []byte{MLowSIDByte}) {
		t.Fatalf("CBR silence failed: out=%x dtx=%v err=%v", out, dtx, err)
	}
	vbrSilence := []byte{0xbb, 0x83, 0x02, 0x02, 0xff, 0xfe, 0xff, 0xfe, 0xff, 0xfe}
	if out, dtx, err := PacketizeOpusForMLow(vbrSilence); err != nil || !dtx || !bytes.Equal(out, []byte{MLowSIDByte}) {
		t.Fatalf("VBR silence failed: out=%x dtx=%v err=%v", out, dtx, err)
	}

	// SILK rejection (config=11 -> 0x58)
	if _, _, err := PacketizeOpusForMLow([]byte{0x58, 0x01, 0x02, 0x03}); err == nil {
		t.Fatal("expected SILK config < 16 to be rejected")
	}

	// Native MLow SMPL single frame (0x52 / 0x10) and multiframe (0x82..0xbf) detection
	if !IsNativeMLowPayload([]byte{0x52, 0xaa, 0xbb}) {
		t.Fatal("expected 0x52 SMPL music frame to be recognized as native MLow")
	}
	if !IsNativeMLowPayload([]byte{0x10, 0xb8, 0x14}) {
		t.Fatal("expected 0x10 SMPL silence frame to be recognized as native MLow")
	}
	if IsNativeMLowPayload([]byte{MLowSIDByte}) {
		t.Fatal("expected 0x90 SID byte to not take the non-DTX native MLow branch")
	}
	if IsNativeMLowPayload([]byte{0xbb, 0x83, 0x10, 0x10}) {
		t.Fatal("expected 0xbb RFC CELT packet to not be recognized as native MLow")
	}
}

func TestProtectAudioRTPPacketWithExtDTXHeader(t *testing.T) {
	keys, err := DeriveE2ESRTPKeys(bytes.Repeat([]byte{0x42}, 32), "116055066296502:13@lid")
	if err != nil {
		t.Fatalf("derive keys: %v", err)
	}
	pkt, err := ProtectAudioRTPPacketWithExt(
		keys,
		0x11223344,
		7,
		1920,
		0,
		[]byte{MLowSIDByte},
		RTPPayloadTypeWhatsAppAudio,
		4,
		false,
		true,
		WhatsAppRTPExtensionDTXWord,
	)
	if err != nil {
		t.Fatalf("protect with ext: %v", err)
	}
	// 20-byte header + 1-byte payload + 4-byte WARP MI tag
	if len(pkt) != 25 {
		t.Fatalf("expected len 25, got %d", len(pkt))
	}
	if got := binary.BigEndian.Uint16(pkt[12:14]); got != WhatsAppRTPExtensionProfile {
		t.Fatalf("expected ext profile 0xdebe, got 0x%04x", got)
	}
	if got := binary.BigEndian.Uint16(pkt[14:16]); got != 1 {
		t.Fatalf("expected ext len 1, got %d", got)
	}
	if got := binary.BigEndian.Uint32(pkt[16:20]); got != WhatsAppRTPExtensionDTXWord {
		t.Fatalf("expected DTX ext word 0x30010000, got 0x%08x", got)
	}
	unprot, err := UnprotectAudioRTPPacket(keys, 0, pkt, 4)
	if err != nil {
		t.Fatalf("unprotect ext packet: %v", err)
	}
	if !bytes.Equal(unprot.Plaintext, []byte{MLowSIDByte}) {
		t.Fatalf("expected decrypted SID payload 0x90, got %x", unprot.Plaintext)
	}
	expectedTag := ComputeWarpMITag(keys.AuthKey, pkt[:21], 0, 4)
	if !bytes.Equal(pkt[21:], expectedTag) {
		t.Fatalf("WARP MI tag mismatch: got %x want %x", pkt[21:], expectedTag)
	}
}
