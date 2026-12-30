package protocol

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
)

const (
	SRTCPAuthTagLen      = 10
	RTCPHeaderLen        = 8
	SRTCPEFlag    uint32 = 0x80000000
	SRTCPIndexMask uint32 = 0x7fffffff
	WhatsAppRTCPCNAMELen = 18
	NTPUnixOffsetSecs uint64 = 2208988800
)

// DeriveSRTCPKeys derives RFC 3711 SRTCP session keys (labels 0x03/0x04/0x05) from a 32-byte
// group epoch root key and participant LID.
func DeriveSRTCPKeys(rawEpoch32 []byte, participantLid string) (*E2ESRTPKeys, error) {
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

	cipherKey, err := aesCmKdf(masterKey, masterSalt, 0x03, 16)
	if err != nil {
		return nil, err
	}
	authKey, err := aesCmKdf(masterKey, masterSalt, 0x04, 20)
	if err != nil {
		return nil, err
	}
	salt, err := aesCmKdf(masterKey, masterSalt, 0x05, 14)
	if err != nil {
		return nil, err
	}

	return &E2ESRTPKeys{
		CipherKey: cipherKey,
		AuthKey:   authKey,
		Salt:      salt,
	}, nil
}

// ProtectSRTCP protects a plain RTCP packet per RFC 3711 §3.4 (AES-128-CTR body, 4B E-flag+index,
// 10B HMAC-SHA1-80 tag).
func ProtectSRTCP(keys *E2ESRTPKeys, senderSSRC uint32, index uint32, rtcpPlain []byte) ([]byte, error) {
	if keys == nil || len(keys.CipherKey) != 16 || len(keys.AuthKey) == 0 || len(keys.Salt) < 14 {
		return nil, errors.New("invalid SRTCP keys")
	}
	idx := index & SRTCPIndexMask
	iv := BuildE2ERTPIV(keys.Salt, senderSSRC, idx>>16, uint16(idx&0xffff))

	split := len(rtcpPlain)
	if split > RTCPHeaderLen {
		split = RTCPHeaderLen
	}

	out := make([]byte, len(rtcpPlain)+4+SRTCPAuthTagLen)
	copy(out, rtcpPlain)

	block, err := aes.NewCipher(keys.CipherKey)
	if err != nil {
		return nil, err
	}
	if split < len(rtcpPlain) {
		cipher.NewCTR(block, iv[:]).XORKeyStream(out[split:len(rtcpPlain)], rtcpPlain[split:])
	}

	binary.BigEndian.PutUint32(out[len(rtcpPlain):len(rtcpPlain)+4], SRTCPEFlag|idx)

	mac := hmac.New(sha1.New, keys.AuthKey)
	mac.Write(out[:len(rtcpPlain)+4])
	tag := mac.Sum(nil)
	copy(out[len(rtcpPlain)+4:], tag[:SRTCPAuthTagLen])
	return out, nil
}

// UnprotectSRTCP authenticates and decrypts an SRTCP packet protected with ProtectSRTCP.
func UnprotectSRTCP(keys *E2ESRTPKeys, senderSSRC uint32, packet []byte) (plain []byte, index uint32, err error) {
	if keys == nil || len(keys.CipherKey) != 16 || len(keys.AuthKey) == 0 || len(keys.Salt) < 14 {
		return nil, 0, errors.New("invalid SRTCP keys")
	}
	if len(packet) < RTCPHeaderLen+4+SRTCPAuthTagLen {
		return nil, 0, errors.New("srtcp packet too short")
	}

	tagStart := len(packet) - SRTCPAuthTagLen
	mac := hmac.New(sha1.New, keys.AuthKey)
	mac.Write(packet[:tagStart])
	expected := mac.Sum(nil)
	if subtle.ConstantTimeCompare(packet[tagStart:], expected[:SRTCPAuthTagLen]) != 1 {
		return nil, 0, errors.New("srtcp auth tag mismatch")
	}

	idxStart := tagStart - 4
	indexWord := binary.BigEndian.Uint32(packet[idxStart:tagStart])
	idx := indexWord & SRTCPIndexMask
	encrypted := (indexWord & SRTCPEFlag) != 0

	plain = make([]byte, idxStart)
	copy(plain, packet[:idxStart])
	if encrypted && idxStart > RTCPHeaderLen {
		iv := BuildE2ERTPIV(keys.Salt, senderSSRC, idx>>16, uint16(idx&0xffff))
		block, cErr := aes.NewCipher(keys.CipherKey)
		if cErr != nil {
			return nil, 0, cErr
		}
		cipher.NewCTR(block, iv[:]).XORKeyStream(plain[RTCPHeaderLen:], packet[RTCPHeaderLen:idxStart])
	}
	return plain, idx, nil
}

// BuildWhatsAppRTCPCNAME generates an 18-byte printable ASCII CNAME for compound Sender Reports.
func BuildWhatsAppRTCPCNAME() [WhatsAppRTCPCNAMELen]byte {
	var raw [8]byte
	_, _ = rand.Read(raw[:])
	hexStr := hex.EncodeToString(raw[:]) // 16 chars
	var cname [WhatsAppRTCPCNAMELen]byte
	copy(cname[0:3], "wa-")
	copy(cname[3:18], hexStr[:15])
	return cname
}

// BuildSenderReportWithSDES constructs a 60-byte compound RTCP packet containing a Sender Report
// (PT 200, 28 bytes) followed by an SDES CNAME item (PT 202, 32 bytes).
func BuildSenderReportWithSDES(ssrc uint32, nowUnixMs int64, rtpTimestamp, packetsSent, octetsSent uint32, cname [WhatsAppRTCPCNAMELen]byte) []byte {
	out := make([]byte, 60)

	// Sender Report (28 bytes)
	out[0] = 0x80 // V=2, P=0, RC=0
	out[1] = 200  // PT=SR
	binary.BigEndian.PutUint16(out[2:4], 6)
	binary.BigEndian.PutUint32(out[4:8], ssrc)

	if nowUnixMs < 0 {
		nowUnixMs = 0
	}
	secs := uint64(nowUnixMs/1000) + NTPUnixOffsetSecs
	ms := uint64(nowUnixMs % 1000)
	ntpFrac := (ms << 32) / 1000
	binary.BigEndian.PutUint32(out[8:12], uint32(secs))
	binary.BigEndian.PutUint32(out[12:16], uint32(ntpFrac))
	binary.BigEndian.PutUint32(out[16:20], rtpTimestamp)
	binary.BigEndian.PutUint32(out[20:24], packetsSent)
	binary.BigEndian.PutUint32(out[24:28], octetsSent)

	// SDES (32 bytes)
	out[28] = 0x81 // V=2, P=0, SC=1
	out[29] = 202  // PT=SDES
	binary.BigEndian.PutUint16(out[30:32], 7)
	binary.BigEndian.PutUint32(out[32:36], ssrc)
	out[36] = 0x01 // CNAME
	out[37] = WhatsAppRTCPCNAMELen
	copy(out[38:56], cname[:])
	// out[56] = 0x00 (END), out[57:60] = 0x00 padding

	return out
}
