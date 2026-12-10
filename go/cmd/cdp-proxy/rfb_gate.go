package main

import (
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// X11 keysyms for modifier keys reset during HUMAN_TAKEOVER -> SYNCING_STATE handback
// to prevent stuck modifier keys when transferring control back to the Agent.
var rfbModifierKeysyms = []uint32{
	0xffe1, // Shift_L
	0xffe2, // Shift_R
	0xffe3, // Control_L
	0xffe4, // Control_R
	0xffe9, // Alt_L
	0xffea, // Alt_R
	0xffeb, // Super_L
	0xffec, // Super_R
}

type rfbSession struct {
	mu          sync.Mutex
	vncConn     net.Conn
	handshaked  bool
	closed      bool
}

func (s *rfbSession) writeRaw(b []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return net.ErrClosed
	}
	_, err := s.vncConn.Write(b)
	return err
}

func (s *rfbSession) sendModifierReset() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || !s.handshaked {
		return false
	}
	var buf []byte
	for _, ks := range rfbModifierKeysyms {
		var msg [8]byte
		msg[0] = 4 // KeyEvent
		msg[1] = 0 // down-flag = false (keyUp)
		binary.BigEndian.PutUint32(msg[4:8], ks)
		buf = append(buf, msg[:]...)
	}
	// PointerEvent with button-mask = 0 (release any held mouse buttons)
	buf = append(buf, 5, 0, 0, 0, 0, 0)
	_, err := s.vncConn.Write(buf)
	return err == nil
}

func (p *CDPProxy) registerRFBSession(s *rfbSession) {
	p.rfbMu.Lock()
	p.rfbSessions[s] = struct{}{}
	p.rfbMu.Unlock()
}

func (p *CDPProxy) unregisterRFBSession(s *rfbSession) {
	p.rfbMu.Lock()
	delete(p.rfbSessions, s)
	p.rfbMu.Unlock()
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
}

// BroadcastRFBModifierReset injects explicit keyUp for all modifier keys + pointer release
// into all connected RFB/VNC sessions when transitioning out of HUMAN_TAKEOVER.
func (p *CDPProxy) BroadcastRFBModifierReset() int {
	p.rfbMu.Lock()
	sessions := make([]*rfbSession, 0, len(p.rfbSessions))
	for s := range p.rfbSessions {
		sessions = append(sessions, s)
	}
	p.rfbMu.Unlock()

	sent := 0
	for _, s := range sessions {
		if s.sendModifierReset() {
			sent++
		}
	}
	if sent > 0 {
		p.mu.Lock()
		p.modifierResetsSent += int64(sent)
		p.mu.Unlock()
	}
	return sent
}

func (p *CDPProxy) handleVNCWS(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	vncAddr := p.upstreamVNC
	p.mu.RUnlock()
	if q := r.URL.Query().Get("vnc"); q != "" {
		vncAddr = q
	}
	if vncAddr == "" {
		http.Error(w, "upstream VNC address not configured", http.StatusServiceUnavailable)
		return
	}

	upgrader := websocket.Upgrader{
		CheckOrigin:  func(r *http.Request) bool { return true },
		Subprotocols: []string{"binary"},
	}
	wsConn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer wsConn.Close()

	vncConn, err := net.DialTimeout("tcp", vncAddr, 5*time.Second)
	if err != nil {
		return
	}
	defer vncConn.Close()

	sess := &rfbSession{vncConn: vncConn}
	p.registerRFBSession(sess)
	defer p.unregisterRFBSession(sess)

	// VNC server -> WS client (raw RFB bytes forwarded as WebSocket BinaryMessage)
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 64*1024)
		for {
			n, err := vncConn.Read(buf)
			if n > 0 {
				if wErr := wsConn.WriteMessage(websocket.BinaryMessage, buf[:n]); wErr != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()

	// WS client -> VNC server with RFB handshake tracking & VIEW_ONLY input gate
	// Handshake states for RFB 3.8 with SecurityType=None (1):
	//   stage 0: 12-byte client ProtocolVersion ("RFB 003.008\n")
	//   stage 1: 1-byte SecurityType selection (0x01)
	//   stage 2: 1-byte ClientInit (shared flag)
	//   stage 3: normal RFB Client-to-Server message stream (gated by mode == HUMAN_TAKEOVER!)
	stage := 0
	var pending []byte

	for {
		_, data, err := wsConn.ReadMessage()
		if err != nil {
			return
		}
		if len(data) == 0 {
			continue
		}
		pending = append(pending, data...)

		for len(pending) > 0 {
			if stage == 0 {
				if len(pending) < 12 {
					break
				}
				if err := sess.writeRaw(pending[:12]); err != nil {
					return
				}
				pending = pending[12:]
				stage = 1
				continue
			}
			if stage == 1 {
				if len(pending) < 1 {
					break
				}
				if err := sess.writeRaw(pending[:1]); err != nil {
					return
				}
				pending = pending[1:]
				stage = 2
				continue
			}
			if stage == 2 {
				if len(pending) < 1 {
					break
				}
				if err := sess.writeRaw(pending[:1]); err != nil {
					return
				}
				pending = pending[1:]
				stage = 3
				sess.mu.Lock()
				sess.handshaked = true
				sess.mu.Unlock()
				continue
			}

			// stage == 3: Parse RFB client-to-server message framing
			msgLen, isInput, known := rfbClientMsgLen(pending)
			if !known {
				// Unknown extension message: drop remainder only if not HUMAN_TAKEOVER
				if p.Mode() == ModeHumanTakeover {
					if err := sess.writeRaw(pending); err != nil {
						return
					}
				}
				pending = nil
				break
			}
			if len(pending) < msgLen {
				break // wait for more bytes
			}
			frame := pending[:msgLen]
			pending = pending[msgLen:]

			if isInput && p.Mode() != ModeHumanTakeover {
				// True VIEW_ONLY enforcement at host boundary: drop human key/pointer/clipboard frames
				p.mu.Lock()
				p.droppedRFBInputs++
				p.mu.Unlock()
				continue
			}
			if err := sess.writeRaw(frame); err != nil {
				return
			}
		}
	}
}

// rfbClientMsgLen returns (totalLength, isInputEvent, knownType) for an RFB client-to-server message.
func rfbClientMsgLen(b []byte) (int, bool, bool) {
	if len(b) == 0 {
		return 0, false, false
	}
	switch b[0] {
	case 0: // SetPixelFormat (20 bytes)
		return 20, false, true
	case 2: // SetEncodings (4 + 4*count bytes)
		if len(b) < 4 {
			return 4, false, true
		}
		count := int(binary.BigEndian.Uint16(b[2:4]))
		return 4 + 4*count, false, true
	case 3: // FramebufferUpdateRequest (10 bytes)
		return 10, false, true
	case 4: // KeyEvent (8 bytes)
		return 8, true, true
	case 5: // PointerEvent (6 bytes)
		return 6, true, true
	case 6: // ClientCutText (8 + len bytes)
		if len(b) < 8 {
			return 8, true, true
		}
		textLen := int(binary.BigEndian.Uint32(b[4:8]))
		return 8 + textLen, true, true
	default:
		return 0, false, false
	}
}

// Keep io import referenced cleanly if needed
var _ = io.EOF
