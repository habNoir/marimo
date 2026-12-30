package protocol

import "errors"

const (
	// WhatsAppRTPExtensionDTXWord marks a WhatsApp audio DTX/SID packet in the 0xdebe extension header.
	WhatsAppRTPExtensionDTXWord uint32 = 0x30010000
	// MLowSIDByte is the canonical 1-byte MLow silence/DTX indicator payload.
	MLowSIDByte byte = 0x90
)

var (
	errMLowEmptyPacket        = errors.New("empty Opus packet")
	errMLowNotCELT            = errors.New("Opus config < 16 is not CELT-only")
	errMLowInvalidFramePack   = errors.New("invalid Opus frame packing")
	errMLowNotEscape          = errors.New("packet is not an MLOW CELT escape")
)

func opusFrameIsSilence(frame []byte) bool {
	return len(frame) == 0 || (len(frame) == 2 && frame[0] == 0xff && frame[1] == 0xfe)
}

func parseOpusFrameSize(packet []byte, offset *int) (int, bool) {
	if *offset >= len(packet) {
		return 0, false
	}
	first := int(packet[*offset])
	*offset++
	if first < 252 {
		return first, true
	}
	if *offset >= len(packet) {
		return 0, false
	}
	second := int(packet[*offset])
	*offset++
	return first + 4*second, true
}

func validTwoFrameVBRBody(body []byte) bool {
	if len(body) == 0 {
		return false
	}
	first := int(body[0])
	var size, fieldLen int
	if first < 252 {
		size = first
		fieldLen = 1
	} else {
		if len(body) < 2 {
			return false
		}
		size = first + 4*int(body[1])
		fieldLen = 2
	}
	return size > 0 && len(body)-fieldLen-size > 0
}

func opusCeltPacketIsSilence(packet []byte) bool {
	if len(packet) == 0 {
		return false
	}
	toc := packet[0]
	switch toc & 0x03 {
	case 0:
		return opusFrameIsSilence(packet[1:])
	case 1:
		body := packet[1:]
		if len(body)%2 != 0 {
			return false
		}
		half := len(body) / 2
		return opusFrameIsSilence(body[:half]) && opusFrameIsSilence(body[half:])
	case 2:
		offset := 1
		firstLen, ok := parseOpusFrameSize(packet, &offset)
		if !ok {
			return false
		}
		split := offset + firstLen
		if split < offset || split > len(packet) {
			return false
		}
		return opusFrameIsSilence(packet[offset:split]) && opusFrameIsSilence(packet[split:])
	case 3:
		if len(packet) < 2 {
			return false
		}
		descriptor := packet[1]
		frameCount := int(descriptor & 0x3f)
		if frameCount == 0 || frameCount > 48 {
			return false
		}
		offset := 2
		padding := 0
		if descriptor&0x40 != 0 {
			for {
				if offset >= len(packet) {
					return false
				}
				b := packet[offset]
				offset++
				if b == 255 {
					padding += 254
				} else {
					padding += int(b)
					break
				}
			}
		}
		payloadEnd := len(packet) - padding
		if payloadEnd < offset {
			return false
		}
		if descriptor&0x80 == 0 {
			body := packet[offset:payloadEnd]
			if len(body)%frameCount != 0 {
				return false
			}
			frameLen := len(body) / frameCount
			if frameLen == 0 {
				return true
			}
			for i := 0; i < frameCount; i++ {
				if !opusFrameIsSilence(body[i*frameLen : (i+1)*frameLen]) {
					return false
				}
			}
			return true
		}

		var lengths [48]int
		encodedLen := 0
		for i := 0; i < frameCount-1; i++ {
			parsed, ok := parseOpusFrameSize(packet, &offset)
			if !ok {
				return false
			}
			encodedLen += parsed
			lengths[i] = parsed
		}
		if offset+encodedLen > payloadEnd {
			return false
		}
		pos := offset
		for i := 0; i < frameCount-1; i++ {
			next := pos + lengths[i]
			if !opusFrameIsSilence(packet[pos:next]) {
				return false
			}
			pos = next
		}
		return opusFrameIsSilence(packet[pos:payloadEnd])
	default:
		return false
	}
}

// IsNativeMLowPayload reports whether payload is already an authentic MLow SMPL
// single frame (TOC bit 7 clear, e.g. 0x10..0x72), as opposed to RFC CELT (TOC >= 0x80)
// or 0x90 SID. Native MLow payloads must be transmitted verbatim on PT=120.
func IsNativeMLowPayload(in []byte) bool {
	return len(in) > 0 && (in[0]&0x80) == 0
}

// PacketizeOpusForMLow rewrites an RFC 6716 CELT-only Opus packet into WhatsApp's
// in-profile MLow CELT escape format (TOC 0xC0..0xFF), or maps DTX/silence to SID (0x90).
// Returns (wirePayload, isDTX, err).
func PacketizeOpusForMLow(in []byte) ([]byte, bool, error) {
	if len(in) == 0 {
		return nil, false, errMLowEmptyPacket
	}
	if len(in) <= 2 {
		return []byte{MLowSIDByte}, true, nil
	}

	toc := in[0]
	config := toc >> 3
	if config < 16 {
		return nil, false, errMLowNotCELT
	}

	if opusCeltPacketIsSilence(in) {
		return []byte{MLowSIDByte}, true, nil
	}

	packing := toc & 0x03
	var out []byte
	switch packing {
	case 0:
		out = make([]byte, len(in))
		copy(out, in)
	case 1:
		bodyLen := len(in) - 1
		if bodyLen == 0 || bodyLen%2 != 0 {
			return nil, false, errMLowInvalidFramePack
		}
		out = make([]byte, len(in)+1)
		out[0] = in[0]
		out[1] = 2
		copy(out[2:], in[1:])
	case 2:
		if !validTwoFrameVBRBody(in[1:]) {
			return nil, false, errMLowInvalidFramePack
		}
		out = make([]byte, len(in)+1)
		out[0] = in[0]
		out[1] = 0x82
		copy(out[2:], in[1:])
	case 3:
		if len(in) < 2 {
			return nil, false, errMLowInvalidFramePack
		}
		fc := in[1] & 0x3f
		if fc == 0 || fc > 48 {
			return nil, false, errMLowInvalidFramePack
		}
		out = make([]byte, len(in))
		copy(out, in)
	}

	mode := config - 16
	stereo := (toc >> 2) & 1
	var multi byte
	if packing != 0 {
		multi = 1
	}
	out[0] = 0xc0 | (mode << 2) | (stereo << 1) | multi
	return out, false, nil
}

// DepacketizeOpusFromMLow restores the RFC 6716 Opus TOC byte from an MLow CELT escape packet.
func DepacketizeOpusFromMLow(in []byte) ([]byte, error) {
	if len(in) == 0 {
		return nil, errMLowEmptyPacket
	}
	toc := in[0]
	if toc&0xc0 != 0xc0 {
		return nil, errMLowNotEscape
	}
	multiple := (toc & 1) != 0
	if multiple {
		if len(in) < 2 {
			return nil, errMLowInvalidFramePack
		}
		fc := in[1] & 0x3f
		if fc == 0 || fc > 48 {
			return nil, errMLowInvalidFramePack
		}
	}

	out := make([]byte, len(in))
	copy(out, in)
	config := 16 + ((toc >> 2) & 0x0f)
	stereo := (toc >> 1) & 1
	var code byte
	if multiple {
		code = 3
	}
	out[0] = (config << 3) | (stereo << 2) | code
	return out, nil
}
