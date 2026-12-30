package protocol

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"io"
	"strings"

	"golang.org/x/crypto/hkdf"
)

const (
	WhatsAppRTPExtensionProfile = 0xdebe
	RTPPayloadTypeWhatsAppAudio = 120
	DefaultWarpMITagLen         = 4

	AppDataSSRCSlotWord  uint32 = 6
	HBHFECTxSSRCSlotWord uint32 = 7
	HBHFECRxSSRCSlotWord uint32 = 8
)

// WasmStreamSlots mirrors WhatsApp's primary device stream descriptor slots: [streamIndex, subType, slotWord].
// Layer 0 = Audio (Media/FEC/NACK), Layer 1 = VideoMain (Media/FEC/NACK), Layer 2 = VideoSecondary
// (derived with "_1" suffix in DeriveLocalStreamPlan, matching WhatsApp 2.27 / zapo — never colliding with slots 6/7/8).
var WasmStreamSlots = [9][3]uint32{
	{0, 0, 0},
	{0, 1, 1},
	{0, 2, 4},
	{1, 0, 2},
	{1, 1, 3},
	{1, 2, 5},
	{2, 0, 2},
	{2, 1, 3},
	{2, 2, 5},
}

// LocalStreamPlan holds all deterministic SSRCs derived for a local group VoIP participant.
type LocalStreamPlan struct {
	AudioSSRC   uint32
	StreamSSRCs [9]uint32
	AppDataSSRC uint32
	HBHFECSSRCs [2]uint32
}

// E2ESRTPKeys holds the AES-128-CTR cipher key, WARP HMAC-SHA1 auth key, and 14-byte SRTP salt.
type E2ESRTPKeys struct {
	CipherKey []byte
	AuthKey   []byte
	Salt      []byte
}

// UnprotectedAudioPacket represents a decrypted WhatsApp E2E-SRTP audio packet.
type UnprotectedAudioPacket struct {
	Seq         uint16
	Timestamp   uint32
	SSRC        uint32
	PayloadType uint8
	Plaintext   []byte
}

// FormatParticipantID normalizes `<user>@lid` into `<user>:0@lid` while keeping `<user>:<device>@lid` intact.
func FormatParticipantID(jid string) string {
	clean := strings.TrimSpace(jid)
	if clean == "" {
		return ""
	}
	atIdx := strings.IndexByte(clean, '@')
	if atIdx < 0 {
		return clean
	}
	userPart := clean[:atIdx]
	serverPart := clean[atIdx+1:]
	if serverPart == "lid" && !strings.Contains(userPart, ":") {
		return userPart + ":0@lid"
	}
	return clean
}

// HKDFSHA256 derives `outLen` bytes using HKDF-SHA256(ikm, salt, info).
func HKDFSHA256(salt, ikm, info []byte, outLen int) ([]byte, error) {
	if outLen <= 0 {
		return nil, errors.New("hkdf output length must be positive")
	}
	r := hkdf.New(sha256.New, ikm, salt, info)
	out := make([]byte, outLen)
	if _, err := io.ReadFull(r, out); err != nil {
		return nil, err
	}
	return out, nil
}

// DeriveWasmParticipantSSRC derives a deterministic little-endian uint32 SSRC for the given slot word.
func DeriveWasmParticipantSSRC(callID, lid string, slotWord uint32) uint32 {
	var salt [4]byte
	binary.LittleEndian.PutUint32(salt[:], slotWord)
	out, err := HKDFSHA256(salt[:], []byte(callID), []byte(FormatParticipantID(lid)), 4)
	if err != nil || len(out) < 4 {
		return 0
	}
	return binary.LittleEndian.Uint32(out)
}

// DeriveLocalStreamPlan computes all 9 stream SSRCs (Audio, VideoMain, VideoSecondary via "_1")
// plus AppData and HBH FEC SSRCs with zero SSRC collisions across stream layers.
func DeriveLocalStreamPlan(callID, selfLid string) LocalStreamPlan {
	formatted := FormatParticipantID(selfLid)
	secondary := formatted + "_1"
	var plan LocalStreamPlan
	for i, slot := range WasmStreamSlots {
		targetID := formatted
		if slot[0] == 2 {
			targetID = secondary
		}
		plan.StreamSSRCs[i] = DeriveWasmParticipantSSRC(callID, targetID, slot[2])
	}
	plan.AudioSSRC = plan.StreamSSRCs[0]
	plan.AppDataSSRC = DeriveWasmParticipantSSRC(callID, formatted, AppDataSSRCSlotWord)
	plan.HBHFECSSRCs = [2]uint32{
		DeriveWasmParticipantSSRC(callID, formatted, HBHFECTxSSRCSlotWord),
		DeriveWasmParticipantSSRC(callID, formatted, HBHFECRxSSRCSlotWord),
	}
	return plan
}

func aesCmKdf(masterKey, masterSalt []byte, label byte, outLen int) ([]byte, error) {
	var iv [16]byte
	copy(iv[0:14], masterSalt[0:14])
	iv[7] ^= label
	block, err := aes.NewCipher(masterKey)
	if err != nil {
		return nil, err
	}
	out := make([]byte, outLen)
	cipher.NewCTR(block, iv[:]).XORKeyStream(out, out)
	return out, nil
}

// DeriveE2ESRTPKeys derives cipherKey (16B), authKey (20B), and salt (14B) from a 32-byte epoch root.
func DeriveE2ESRTPKeys(rawEpoch32 []byte, participantLid string) (*E2ESRTPKeys, error) {
	if len(rawEpoch32) < 32 {
		return nil, errors.New("rawEpoch32 must be at least 32 bytes")
	}
	participantID := FormatParticipantID(participantLid)
	master, err := HKDFSHA256(make([]byte, 32), rawEpoch32[:32], []byte(participantID), 46)
	if err != nil {
		return nil, err
	}
	masterKey := master[0:16]
	masterSalt := master[16:30]

	cipherKey, err := aesCmKdf(masterKey, masterSalt, 0x00, 16)
	if err != nil {
		return nil, err
	}
	authKey, err := aesCmKdf(masterKey, masterSalt, 0x01, 20)
	if err != nil {
		return nil, err
	}
	salt, err := aesCmKdf(masterKey, masterSalt, 0x02, 14)
	if err != nil {
		return nil, err
	}

	return &E2ESRTPKeys{
		CipherKey: cipherKey,
		AuthKey:   authKey,
		Salt:      salt,
	}, nil
}

// BuildE2ERTPIV builds the 16-byte AES-128-CTR IV for WhatsApp E2E-SRTP RTP packets.
func BuildE2ERTPIV(salt14 []byte, ssrc, roc uint32, seq uint16) [16]byte {
	var iv [16]byte
	n := len(salt14)
	if n > 14 {
		n = 14
	}
	copy(iv[14-n:14], salt14[:n])

	iv[4] ^= byte(ssrc >> 24)
	iv[5] ^= byte(ssrc >> 16)
	iv[6] ^= byte(ssrc >> 8)
	iv[7] ^= byte(ssrc)

	pktIndex := (uint64(roc) << 16) | uint64(seq)
	iv[8] ^= byte(pktIndex >> 40)
	iv[9] ^= byte(pktIndex >> 32)
	iv[10] ^= byte(pktIndex >> 24)
	iv[11] ^= byte(pktIndex >> 16)
	iv[12] ^= byte(pktIndex >> 8)
	iv[13] ^= byte(pktIndex)
	return iv
}

// ComputeWarpMITag computes the truncated WARP MESSAGE-INTEGRITY HMAC-SHA1 tag over packetWithoutTag || rocBE32.
func ComputeWarpMITag(authKey, packetWithoutTag []byte, roc uint32, tagLen int) []byte {
	if tagLen < 1 {
		tagLen = 1
	} else if tagLen > 20 {
		tagLen = 20
	}
	var rocBuf [4]byte
	binary.BigEndian.PutUint32(rocBuf[:], roc)
	mac := hmac.New(sha1.New, authKey)
	mac.Write(packetWithoutTag)
	mac.Write(rocBuf[:])
	sum := mac.Sum(nil)
	out := make([]byte, tagLen)
	copy(out, sum[:tagLen])
	return out
}

// ProtectAudioRTPPacket wraps an Opus frame with WhatsApp's 16-byte RTP WARP header,
// encrypts the payload using AES-128-CTR, and appends the WARP MI tag.
func ProtectAudioRTPPacket(
	keys *E2ESRTPKeys,
	ssrc uint32,
	seq uint16,
	timestamp uint32,
	roc uint32,
	payload []byte,
	payloadType uint8,
	warpMITagLen int,
	marker bool,
) ([]byte, error) {
	if keys == nil || len(keys.CipherKey) != 16 || len(keys.AuthKey) == 0 || len(keys.Salt) < 14 {
		return nil, errors.New("invalid E2E-SRTP keys")
	}
	if warpMITagLen < 1 {
		warpMITagLen = DefaultWarpMITagLen
	} else if warpMITagLen > 20 {
		warpMITagLen = 20
	}

	out := make([]byte, 16+len(payload)+warpMITagLen)
	out[0] = 0x90
	var ptByte byte = payloadType & 0x7f
	if marker {
		ptByte |= 0x80
	}
	out[1] = ptByte
	binary.BigEndian.PutUint16(out[2:4], seq)
	binary.BigEndian.PutUint32(out[4:8], timestamp)
	binary.BigEndian.PutUint32(out[8:12], ssrc)
	binary.BigEndian.PutUint16(out[12:14], WhatsAppRTPExtensionProfile)
	binary.BigEndian.PutUint16(out[14:16], 0)

	block, err := aes.NewCipher(keys.CipherKey)
	if err != nil {
		return nil, err
	}
	iv := BuildE2ERTPIV(keys.Salt, ssrc, roc, seq)
	withoutTag := out[:16+len(payload)]
	cipher.NewCTR(block, iv[:]).XORKeyStream(out[16:16+len(payload)], payload)

	tag := ComputeWarpMITag(keys.AuthKey, withoutTag, roc, warpMITagLen)
	copy(out[16+len(payload):], tag)
	return out, nil
}

// ProtectAudioRTPPacketWithExt wraps an audio payload with either WhatsApp's 16-byte RTP WARP header
// or a 20-byte header carrying one 32-bit 0xdebe extension word (e.g., DTX 0x30010000).
func ProtectAudioRTPPacketWithExt(
	keys *E2ESRTPKeys,
	ssrc uint32,
	seq uint16,
	timestamp uint32,
	roc uint32,
	payload []byte,
	payloadType uint8,
	warpMITagLen int,
	marker bool,
	hasExtWord bool,
	extWord uint32,
) ([]byte, error) {
	if !hasExtWord {
		return ProtectAudioRTPPacket(keys, ssrc, seq, timestamp, roc, payload, payloadType, warpMITagLen, marker)
	}
	if keys == nil || len(keys.CipherKey) != 16 || len(keys.AuthKey) == 0 || len(keys.Salt) < 14 {
		return nil, errors.New("invalid E2E-SRTP keys")
	}
	if warpMITagLen < 1 {
		warpMITagLen = DefaultWarpMITagLen
	} else if warpMITagLen > 20 {
		warpMITagLen = 20
	}

	const hdrLen = 20
	out := make([]byte, hdrLen+len(payload)+warpMITagLen)
	out[0] = 0x90
	var ptByte byte = payloadType & 0x7f
	if marker {
		ptByte |= 0x80
	}
	out[1] = ptByte
	binary.BigEndian.PutUint16(out[2:4], seq)
	binary.BigEndian.PutUint32(out[4:8], timestamp)
	binary.BigEndian.PutUint32(out[8:12], ssrc)
	binary.BigEndian.PutUint16(out[12:14], WhatsAppRTPExtensionProfile)
	binary.BigEndian.PutUint16(out[14:16], 1)
	binary.BigEndian.PutUint32(out[16:20], extWord)

	block, err := aes.NewCipher(keys.CipherKey)
	if err != nil {
		return nil, err
	}
	iv := BuildE2ERTPIV(keys.Salt, ssrc, roc, seq)
	withoutTag := out[:hdrLen+len(payload)]
	cipher.NewCTR(block, iv[:]).XORKeyStream(out[hdrLen:hdrLen+len(payload)], payload)

	tag := ComputeWarpMITag(keys.AuthKey, withoutTag, roc, warpMITagLen)
	copy(out[hdrLen+len(payload):], tag)
	return out, nil
}

// UnprotectAudioRTPPacket verifies the WARP MI tag and decrypts an E2E-SRTP audio packet.
func UnprotectAudioRTPPacket(keys *E2ESRTPKeys, roc uint32, packet []byte, warpMITagLen int) (*UnprotectedAudioPacket, error) {
	if keys == nil || len(keys.CipherKey) != 16 || len(keys.AuthKey) == 0 || len(keys.Salt) < 14 {
		return nil, errors.New("invalid E2E-SRTP keys")
	}
	if warpMITagLen < 1 {
		warpMITagLen = DefaultWarpMITagLen
	} else if warpMITagLen > 20 {
		warpMITagLen = 20
	}
	if len(packet) < 12+warpMITagLen {
		return nil, errors.New("packet too short")
	}

	split := len(packet) - warpMITagLen
	withoutTag := packet[:split]
	receivedTag := packet[split:]
	expectedTag := ComputeWarpMITag(keys.AuthKey, withoutTag, roc, warpMITagLen)
	if subtle.ConstantTimeCompare(receivedTag, expectedTag) != 1 {
		return nil, errors.New("warp mi tag mismatch")
	}

	csrcCount := int(withoutTag[0] & 0x0f)
	hasExt := (withoutTag[0] & 0x10) != 0
	hdrLen := 12 + csrcCount*4
	if hasExt {
		if len(withoutTag) < hdrLen+4 {
			return nil, errors.New("truncated rtp extension header")
		}
		extWords := int(binary.BigEndian.Uint16(withoutTag[hdrLen+2 : hdrLen+4]))
		hdrLen += 4 + extWords*4
	}
	if len(withoutTag) < hdrLen {
		return nil, errors.New("truncated rtp header")
	}

	seq := binary.BigEndian.Uint16(withoutTag[2:4])
	timestamp := binary.BigEndian.Uint32(withoutTag[4:8])
	ssrc := binary.BigEndian.Uint32(withoutTag[8:12])
	payloadType := withoutTag[1] & 0x7f

	block, err := aes.NewCipher(keys.CipherKey)
	if err != nil {
		return nil, err
	}
	iv := BuildE2ERTPIV(keys.Salt, ssrc, roc, seq)
	plaintext := make([]byte, len(withoutTag)-hdrLen)
	cipher.NewCTR(block, iv[:]).XORKeyStream(plaintext, withoutTag[hdrLen:])

	return &UnprotectedAudioPacket{
		Seq:         seq,
		Timestamp:   timestamp,
		SSRC:        ssrc,
		PayloadType: payloadType,
		Plaintext:   plaintext,
	}, nil
}
