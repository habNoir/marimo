package protocol

import "errors"

// RelayPacketKind classifies a packet on the WhatsApp relay channel after group forwarding unwrap.
type RelayPacketKind int

const (
	RelayPacketOther RelayPacketKind = iota
	RelayPacketStun
	RelayPacketRtcp
	RelayPacketRtp
)

// UnwrapGroupForwardingPacket strips the 0x09 WARP forwarding envelope that conference relays
// wrap around forwarded group media packets. Non-0x09 packets pass through unchanged.
func UnwrapGroupForwardingPacket(data []byte) (payload []byte, groupForwarded bool, err error) {
	if len(data) == 0 || data[0] != 0x09 {
		return data, false, nil
	}
	if len(data) < 4 {
		return nil, false, errors.New("truncated group forwarding envelope")
	}
	headerLen := 4 + int(data[1]&0x7f)*2
	if headerLen > len(data) {
		return nil, false, errors.New("truncated group forwarding envelope")
	}
	inner := data[headerLen:]
	if len(inner) < 8 || (inner[0]>>6) != 2 {
		return nil, false, errors.New("non-rtp payload inside group forwarding envelope")
	}
	return inner, true, nil
}

// ClassifyRelayPacket classifies an unwrapped relay packet per RFC 5761 / RFC 7983.
func ClassifyRelayPacket(data []byte) RelayPacketKind {
	if len(data) < 2 {
		return RelayPacketOther
	}
	if (data[0] & 0xc0) == 0 {
		return RelayPacketStun
	}
	if (data[0] >> 6) == 2 {
		if len(data) >= 8 && data[1] >= 192 && data[1] <= 223 {
			return RelayPacketRtcp
		}
		return RelayPacketRtp
	}
	return RelayPacketOther
}
