package protocol

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/binary"
	"errors"
	"net"
	"sort"
	"strings"
)

const (
	STUNMagic   uint32 = 0x2112a442
	STUNXorPort uint16 = 0x2112

	STUNMsgBindingRequest  uint16 = 0x0001
	STUNMsgAllocateRequest uint16 = 0x0003
	STUNMsgBindingSuccess  uint16 = 0x0101
	STUNMsgAllocateSuccess uint16 = 0x0103
	STUNMsgBindingError    uint16 = 0x0111
	STUNMsgAllocateError   uint16 = 0x0113
	STUNMsgWhatsAppPing    uint16 = 0x0801
	STUNMsgWhatsAppPong    uint16 = 0x0802

	AttrMessageIntegrity      uint16 = 0x0008
	AttrErrorCode             uint16 = 0x0009
	AttrWasmRelayEndpoint     uint16 = 0x0016
	AttrRelayToken            uint16 = 0x4000
	AttrReceiverSubscriptions uint16 = 0x4021
	AttrStreamDescriptors     uint16 = 0x4024
	AttrSenderSubscriptionsV2 uint16 = 0x4025
	AttrParticipantCount      uint16 = 0x805a
)

var stunXorAddr = [4]byte{0x21, 0x12, 0xa4, 0x42}

func pbVarint(value uint64) []byte {
	var out [10]byte
	i := 0
	for value >= 0x80 {
		out[i] = byte((value & 0x7f) | 0x80)
		value >>= 7
		i++
	}
	out[i] = byte(value)
	return out[:i+1]
}

func pbTag(fieldNumber uint64, wireType uint64) []byte {
	return pbVarint((fieldNumber << 3) | wireType)
}

func pbLenDelim(fieldNumber uint64, payload []byte) []byte {
	tag := pbTag(fieldNumber, 2)
	lenBytes := pbVarint(uint64(len(payload)))
	out := make([]byte, 0, len(tag)+len(lenBytes)+len(payload))
	out = append(out, tag...)
	out = append(out, lenBytes...)
	out = append(out, payload...)
	return out
}

func stunAttr(attrType uint16, value []byte) []byte {
	pad := (4 - (len(value) % 4)) % 4
	out := make([]byte, 4+len(value)+pad)
	binary.BigEndian.PutUint16(out[0:2], attrType)
	binary.BigEndian.PutUint16(out[2:4], uint16(len(value)))
	copy(out[4:], value)
	return out
}

// EncodeXorRelayEndpoint encodes an IPv4 address and port into WhatsApp's 6-byte XOR relay endpoint value.
func EncodeXorRelayEndpoint(ipv4 string, port int) ([]byte, error) {
	ip := net.ParseIP(strings.TrimSpace(ipv4)).To4()
	if ip == nil {
		return nil, errors.New("invalid IPv4 address")
	}
	if port < 1 || port > 65535 {
		return nil, errors.New("invalid port")
	}
	out := make([]byte, 6)
	binary.BigEndian.PutUint16(out[0:2], uint16(port)^STUNXorPort)
	for i := 0; i < 4; i++ {
		out[2+i] = ip[i] ^ stunXorAddr[i]
	}
	return out, nil
}

// CreateWasmStreamDescriptorsFromSsrcs builds the 0x4024 stream descriptors protobuf blob:
// Layer 0 (Audio), Layer 1 (VideoMain), Layer 2 (VideoSecondary), optional Layer 5 (AppData, payloadType=4),
// and optional HBH-FEC descriptors only when non-zero SSRCs are explicitly supplied.
func CreateWasmStreamDescriptorsFromSsrcs(streamSsrcs [9]uint32, hbhFecSsrcs [2]uint32) []byte {
	return CreateWasmStreamDescriptorsWithAppData(streamSsrcs, 0, hbhFecSsrcs)
}

// CreateWasmStreamDescriptorsWithAppData builds the self-only 0x4024 stream descriptors including
// Layer 5 AppData (payloadType=4) to match WhatsApp 2.27 / zapo group SFU declarations.
func CreateWasmStreamDescriptorsWithAppData(streamSsrcs [9]uint32, appDataSsrc uint32, hbhFecSsrcs [2]uint32) []byte {
	var out []byte
	for i, slot := range WasmStreamSlots {
		streamIndex := slot[0]
		subType := slot[1]
		ssrc := streamSsrcs[i]
		if ssrc == 0 {
			continue
		}
		var descParts []byte
		if streamIndex != 0 {
			descParts = append(descParts, pbTag(1, 0)...)
			descParts = append(descParts, pbVarint(uint64(streamIndex))...)
		}
		if subType != 0 {
			descParts = append(descParts, pbTag(2, 0)...)
			descParts = append(descParts, pbVarint(uint64(subType))...)
		}
		descParts = append(descParts, pbTag(3, 0)...)
		descParts = append(descParts, pbVarint(uint64(ssrc))...)
		out = append(out, pbLenDelim(1, descParts)...)
	}

	if appDataSsrc != 0 {
		var appDesc []byte
		appDesc = append(appDesc, pbTag(1, 0)...)
		appDesc = append(appDesc, pbVarint(5)...) // StreamLayer AppDataStream0
		appDesc = append(appDesc, pbTag(2, 0)...)
		appDesc = append(appDesc, pbVarint(4)...) // PayloadType AppData
		appDesc = append(appDesc, pbTag(3, 0)...)
		appDesc = append(appDesc, pbVarint(uint64(appDataSsrc))...)
		out = append(out, pbLenDelim(1, appDesc)...)
	}

	for idx, ssrc := range hbhFecSsrcs {
		if ssrc == 0 {
			continue
		}
		var desc []byte
		desc = append(desc, pbTag(1, 0)...)
		desc = append(desc, pbVarint(uint64(idx+3))...)
		desc = append(desc, pbTag(2, 0)...)
		desc = append(desc, pbVarint(3)...)
		desc = append(desc, pbTag(3, 0)...)
		desc = append(desc, pbVarint(uint64(ssrc))...)
		out = append(out, pbLenDelim(1, desc)...)
	}
	return out
}

func normalizePIDs(participantPids []int) []int {
	if len(participantPids) == 0 {
		return nil
	}
	seen := make(map[int]struct{}, len(participantPids))
	out := make([]int, 0, len(participantPids))
	for _, p := range participantPids {
		if p < 0 {
			continue
		}
		if _, ok := seen[p]; ok {
			continue
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	sort.Ints(out)
	return out
}

func createWasmSenderSubscription(ssrcs []uint32, pids []int, isVideo bool) []byte {
	var packed []byte
	for _, s := range ssrcs {
		if s != 0 {
			packed = append(packed, pbVarint(uint64(s))...)
		}
	}
	subParts := pbLenDelim(1, packed)
	for _, pid := range pids {
		var pParts []byte
		pParts = append(pParts, pbTag(1, 0)...)
		pParts = append(pParts, pbVarint(uint64(pid))...)
		if isVideo {
			pParts = append(pParts, pbTag(2, 0)...)
			pParts = append(pParts, pbVarint(1)...)
		}
		subParts = append(subParts, pbLenDelim(2, pParts)...)
	}
	wrapper := pbLenDelim(1, subParts)
	return pbLenDelim(1, wrapper)
}

func createWasmGroupSenderSubscriptions(streamSsrcs [9]uint32, appDataSsrc uint32, pids []int) []byte {
	var out []byte
	out = append(out, createWasmSenderSubscription(streamSsrcs[3:6], pids, true)...)
	out = append(out, createWasmSenderSubscription(streamSsrcs[6:9], nil, false)...)
	out = append(out, createWasmSenderSubscription(streamSsrcs[0:3], pids, false)...)
	out = append(out, createWasmSenderSubscription([]uint32{appDataSsrc}, pids, false)...)
	return out
}

func createWasmGroupReceiverSubscriptions(pids []int) []byte {
	var out []byte
	for _, pid := range pids {
		var pBuf []byte
		pBuf = append(pBuf, pbTag(1, 0)...)
		pBuf = append(pBuf, pbVarint(uint64(pid))...)
		out = append(out, pbLenDelim(2, pBuf)...)
	}
	return out
}

func encodeStunRequest(msgType uint16, txID []byte, attrsBuf []byte, integrityKey []byte) ([]byte, error) {
	if len(txID) == 0 {
		txID = make([]byte, 12)
		if _, err := rand.Read(txID); err != nil {
			return nil, err
		}
	} else if len(txID) != 12 {
		return nil, errors.New("stun transactionId must be 12 bytes")
	}

	body := attrsBuf
	if len(integrityKey) > 0 {
		pseudoLen := uint16(len(body) + 24)
		var pseudo [20]byte
		binary.BigEndian.PutUint16(pseudo[0:2], msgType)
		binary.BigEndian.PutUint16(pseudo[2:4], pseudoLen)
		binary.BigEndian.PutUint32(pseudo[4:8], STUNMagic)
		copy(pseudo[8:20], txID)

		mac := hmac.New(sha1.New, integrityKey)
		mac.Write(pseudo[:])
		mac.Write(body)
		miAttr := stunAttr(AttrMessageIntegrity, mac.Sum(nil))
		combined := make([]byte, len(body)+len(miAttr))
		copy(combined, body)
		copy(combined[len(body):], miAttr)
		body = combined
	}

	out := make([]byte, 20+len(body))
	binary.BigEndian.PutUint16(out[0:2], msgType)
	binary.BigEndian.PutUint16(out[2:4], uint16(len(body)))
	binary.BigEndian.PutUint32(out[4:8], STUNMagic)
	copy(out[8:20], txID)
	copy(out[20:], body)
	return out, nil
}

// AllocateRequestParams groups inputs for BuildWasmGroupStunAllocateRequest.
type AllocateRequestParams struct {
	TransactionID   []byte
	RelayToken      []byte
	EndpointXor     []byte
	IntegrityKey    []byte
	StreamSSRCs     [9]uint32
	AppDataSSRC     uint32
	HBHFECSSRCs     [2]uint32
	ParticipantPIDs []int
}

// BuildWasmGroupStunAllocateRequest builds a complete WhatsApp group relay STUN Allocate packet.
// Never advertises phantom HBH-FEC SSRCs (we do not transmit HBH-FEC parity streams) so 2+ user SFU
// forwarding never stalls or corrupts StreamDescriptor (0x4024) entries.
func BuildWasmGroupStunAllocateRequest(p AllocateRequestParams) ([]byte, error) {
	if len(p.EndpointXor) < 6 {
		return nil, errors.New("endpointXor must be 6 bytes")
	}
	pids := normalizePIDs(p.ParticipantPIDs)
	var noFec [2]uint32
	descriptors := CreateWasmStreamDescriptorsWithAppData(p.StreamSSRCs, p.AppDataSSRC, noFec)

	var body []byte
	body = append(body, stunAttr(AttrRelayToken, p.RelayToken)...)
	if len(pids) > 0 {
		body = append(body, stunAttr(AttrSenderSubscriptionsV2, createWasmGroupSenderSubscriptions(p.StreamSSRCs, p.AppDataSSRC, pids))...)
		body = append(body, stunAttr(AttrReceiverSubscriptions, createWasmGroupReceiverSubscriptions(pids))...)
	}
	body = append(body, stunAttr(AttrStreamDescriptors, descriptors)...)
	if len(pids) > 0 {
		body = append(body, stunAttr(AttrParticipantCount, pbVarint(uint64(len(pids))))...)
	}

	var epAttr [8]byte
	binary.BigEndian.PutUint16(epAttr[0:2], 1)
	copy(epAttr[2:8], p.EndpointXor[:6])
	body = append(body, stunAttr(AttrWasmRelayEndpoint, epAttr[:])...)

	return encodeStunRequest(STUNMsgAllocateRequest, p.TransactionID, body, p.IntegrityKey)
}

// BuildRawUDPGroupStunAllocateRequest builds a clean mobile/raw-UDP group relay STUN Allocate
// matching zapo's WaRelayRegistration (0x4000 token + 0x4024 self-only layered descriptors +
// 0x0016 XOR-RELAYED-ADDRESS + 0x0008 MESSAGE-INTEGRITY, no Web-only 0x4025/0x4021 video subs).
func BuildRawUDPGroupStunAllocateRequest(p AllocateRequestParams) ([]byte, error) {
	if len(p.EndpointXor) < 6 {
		return nil, errors.New("endpointXor must be 6 bytes")
	}
	var noFec [2]uint32
	descriptors := CreateWasmStreamDescriptorsWithAppData(p.StreamSSRCs, p.AppDataSSRC, noFec)

	var body []byte
	body = append(body, stunAttr(AttrRelayToken, p.RelayToken)...)
	body = append(body, stunAttr(AttrStreamDescriptors, descriptors)...)

	var epAttr [8]byte
	binary.BigEndian.PutUint16(epAttr[0:2], 1)
	copy(epAttr[2:8], p.EndpointXor[:6])
	body = append(body, stunAttr(AttrWasmRelayEndpoint, epAttr[:])...)

	return encodeStunRequest(STUNMsgAllocateRequest, p.TransactionID, body, p.IntegrityKey)
}

// BuildWhatsappPing builds a 20-byte WhatsApp STUN consent ping (0x0801).
func BuildWhatsappPing(txID []byte) []byte {
	out := make([]byte, 20)
	binary.BigEndian.PutUint16(out[0:2], STUNMsgWhatsAppPing)
	binary.BigEndian.PutUint32(out[4:8], STUNMagic)
	if len(txID) >= 12 {
		copy(out[8:20], txID[:12])
	} else {
		_, _ = rand.Read(out[8:20])
	}
	return out
}

// IsStunPacket checks RFC 5389 / RFC 7983 first-byte STUN prefix bits.
func IsStunPacket(data []byte) bool {
	return len(data) >= 2 && (data[0]&0xc0) == 0x00
}

// IsCompleteStunPacket validates header, magic cookie, and aligned body length.
func IsCompleteStunPacket(data []byte) bool {
	if !IsStunPacket(data) || len(data) < 20 {
		return false
	}
	if binary.BigEndian.Uint32(data[4:8]) != STUNMagic {
		return false
	}
	bodyLen := int(binary.BigEndian.Uint16(data[2:4]))
	return bodyLen%4 == 0 && len(data) >= 20+bodyLen
}

// GetStunMessageType returns the 14-bit STUN message type.
func GetStunMessageType(data []byte) (uint16, bool) {
	if len(data) < 2 {
		return 0, false
	}
	return ((uint16(data[0]&0x3f) << 8) | uint16(data[1])), true
}

// IsAllocateSuccess returns true for STUN Allocate Success (0x0103) or Binding Success (0x0101).
func IsAllocateSuccess(data []byte) bool {
	if !IsCompleteStunPacket(data) {
		return false
	}
	t, ok := GetStunMessageType(data)
	return ok && (t == STUNMsgAllocateSuccess || t == STUNMsgBindingSuccess)
}

// IsAllocateError returns true for STUN Allocate Error (0x0113).
func IsAllocateError(data []byte) bool {
	if !IsCompleteStunPacket(data) {
		return false
	}
	t, ok := GetStunMessageType(data)
	return ok && t == STUNMsgAllocateError
}

// ParseStunErrorCode extracts the RFC 5389 ERROR-CODE (0x0009) integer code and reason if present.
func ParseStunErrorCode(data []byte) (int, string, bool) {
	if !IsCompleteStunPacket(data) {
		return 0, "", false
	}
	bodyLen := int(binary.BigEndian.Uint16(data[2:4]))
	off := 20
	end := 20 + bodyLen
	for off+4 <= end {
		attrType := binary.BigEndian.Uint16(data[off : off+2])
		attrLen := int(binary.BigEndian.Uint16(data[off+2 : off+4]))
		off += 4
		if off+attrLen > end {
			break
		}
		if attrType == AttrErrorCode && attrLen >= 4 {
			cls := int(data[off+2] & 0x07)
			num := int(data[off+3])
			reason := strings.TrimRight(string(data[off+4:off+attrLen]), "\x00")
			return cls*100 + num, strings.TrimSpace(reason), true
		}
		pad := (4 - (attrLen % 4)) % 4
		off += attrLen + pad
	}
	return 0, "", false
}

// IsWhatsappPong checks for STUN message type 0x0802 (and optional matching 12-byte txID).
func IsWhatsappPong(data []byte, txID []byte) bool {
	if !IsStunPacket(data) || len(data) < 20 {
		return false
	}
	t, ok := GetStunMessageType(data)
	if !ok || t != STUNMsgWhatsAppPong {
		return false
	}
	if len(txID) < 12 {
		return true
	}
	return bytes.Equal(data[8:20], txID[:12])
}
