import React, { useEffect, useRef, useState } from "react";

interface BrowserCanvasProps {
  vncWsUrl: string | null;
  interactive: boolean;
  connectKey?: number;
}

/**
 * Lightweight zero-dependency HTML5 <canvas> RFB 3.8 WebSocket viewer.
 * Renders real guest Chromium frames from host cdp-proxy (/vnc) and forwards
 * mouse/keyboard input ONLY when interactive (HUMAN_TAKEOVER) is active.
 */
export const BrowserCanvas: React.FC<BrowserCanvasProps> = ({ vncWsUrl, interactive, connectKey = 0 }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;

  const [status, setStatus] = useState<string>("未启动");
  const [dims, setDims] = useState<{ w: number; h: number }>({ w: 1280, h: 720 });
  const [framesReceived, setFramesReceived] = useState(0);

  useEffect(() => {
    setFramesReceived(0);
    if (!vncWsUrl) {
      setStatus("云端浏览器未启动");
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (canvas && ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      return;
    }

    let cancelled = false;
    let rxBuf = new Uint8Array(0);
    let stage: "ver" | "secCount" | "secTypes" | "secResult" | "srvInit" | "name" | "loop" = "ver";
    let expected = 12;
    let width = 1280;
    let height = 720;
    let pollTimer: number | null = null;

    const ws = new WebSocket(vncWsUrl, "binary");
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;
    setStatus("正在连接 RFB 实时画面…");

    const sendBytes = (bytes: Uint8Array) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
    };

    const requestUpdate = (incremental: boolean) => {
      const req = new Uint8Array(10);
      const dv = new DataView(req.buffer);
      req[0] = 3;
      req[1] = incremental ? 1 : 0;
      dv.setUint16(2, 0, false);
      dv.setUint16(4, 0, false);
      dv.setUint16(6, width, false);
      dv.setUint16(8, height, false);
      sendBytes(req);
    };

    const appendBytes = (chunk: Uint8Array) => {
      const merged = new Uint8Array(rxBuf.length + chunk.length);
      merged.set(rxBuf, 0);
      merged.set(chunk, rxBuf.length);
      rxBuf = merged;
    };

    const consume = (n: number): Uint8Array => {
      const out = rxBuf.subarray(0, n);
      rxBuf = rxBuf.subarray(n);
      return out;
    };

    const processBuffer = () => {
      while (!cancelled) {
        if (stage === "ver") {
          if (rxBuf.length < 12) return;
          consume(12);
          sendBytes(new TextEncoder().encode("RFB 003.008\n"));
          stage = "secCount";
          continue;
        }
        if (stage === "secCount") {
          if (rxBuf.length < 1) return;
          expected = consume(1)[0];
          stage = "secTypes";
          continue;
        }
        if (stage === "secTypes") {
          if (rxBuf.length < expected) return;
          consume(expected);
          sendBytes(new Uint8Array([1])); // SecurityType None
          stage = "secResult";
          continue;
        }
        if (stage === "secResult") {
          if (rxBuf.length < 4) return;
          consume(4);
          sendBytes(new Uint8Array([1])); // ClientInit shared=1
          stage = "srvInit";
          continue;
        }
        if (stage === "srvInit") {
          if (rxBuf.length < 24) return;
          const init = consume(24);
          const dv = new DataView(init.buffer, init.byteOffset, init.byteLength);
          width = dv.getUint16(0, false);
          height = dv.getUint16(2, false);
          expected = dv.getUint32(20, false);
          setDims({ w: width, h: height });
          stage = "name";
          continue;
        }
        if (stage === "name") {
          if (rxBuf.length < expected) return;
          consume(expected);
          const spf = new Uint8Array(20);
          const dv = new DataView(spf.buffer);
          spf[0] = 0;
          spf[4] = 32;
          spf[5] = 24;
          spf[6] = 0;
          spf[7] = 1;
          dv.setUint16(8, 255, false);
          dv.setUint16(10, 255, false);
          dv.setUint16(12, 255, false);
          spf[14] = 0;
          spf[15] = 8;
          spf[16] = 16;
          sendBytes(spf);
          const se = new Uint8Array(8);
          const sedv = new DataView(se.buffer);
          se[0] = 2;
          sedv.setUint16(2, 1, false);
          sedv.setInt32(4, 0, false);
          sendBytes(se);

          stage = "loop";
          setStatus(`实时流 ${width}×${height}`);
          requestUpdate(false);
          pollTimer = window.setInterval(() => requestUpdate(true), 220);
          continue;
        }
        if (stage === "loop") {
          if (rxBuf.length < 1) return;
          const msgType = rxBuf[0];
          if (msgType === 0) {
            if (rxBuf.length < 4) return;
            const dv = new DataView(rxBuf.buffer, rxBuf.byteOffset, rxBuf.byteLength);
            const numRects = dv.getUint16(2, false);
            let offset = 4;
            const rects: Array<{ x: number; y: number; w: number; h: number; start: number; len: number }> = [];
            for (let i = 0; i < numRects; i++) {
              if (rxBuf.length < offset + 12) return;
              const rx = dv.getUint16(offset, false);
              const ry = dv.getUint16(offset + 2, false);
              const rw = dv.getUint16(offset + 4, false);
              const rh = dv.getUint16(offset + 6, false);
              const len = rw * rh * 4;
              offset += 12;
              if (rxBuf.length < offset + len) return;
              rects.push({ x: rx, y: ry, w: rw, h: rh, start: offset, len });
              offset += len;
            }
            const frame = consume(offset);
            const canvas = canvasRef.current;
            const ctx = canvas?.getContext("2d");
            if (canvas && ctx) {
              for (const r of rects) {
                const img = ctx.createImageData(r.w, r.h);
                const src = frame.subarray(r.start, r.start + r.len);
                for (let p = 0; p < src.length; p += 4) {
                  img.data[p] = src[p];
                  img.data[p + 1] = src[p + 1];
                  img.data[p + 2] = src[p + 2];
                  img.data[p + 3] = 255;
                }
                ctx.putImageData(img, r.x, r.y);
              }
              if (rects.length > 0) {
                setFramesReceived((n) => n + 1);
              }
            }
            continue;
          }
          if (msgType === 2) {
            consume(1);
            continue;
          }
          if (msgType === 3) {
            if (rxBuf.length < 8) return;
            const len = new DataView(rxBuf.buffer, rxBuf.byteOffset, rxBuf.byteLength).getUint32(4, false);
            if (rxBuf.length < 8 + len) return;
            consume(8 + len);
            continue;
          }
          return;
        }
      }
    };

    ws.onmessage = (ev) => {
      appendBytes(new Uint8Array(ev.data as ArrayBuffer));
      processBuffer();
    };
    ws.onclose = () => {
      if (!cancelled) setStatus("连接已断开");
    };
    ws.onerror = () => {
      if (!cancelled) setStatus("画面流等待重连");
    };

    return () => {
      cancelled = true;
      if (pollTimer !== null) clearInterval(pollTimer);
      ws.close();
    };
  }, [vncWsUrl, connectKey]);

  const sendPointer = (e: React.MouseEvent<HTMLCanvasElement>, buttons: number) => {
    if (!interactiveRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * dims.w);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * dims.h);
    const buf = new Uint8Array(6);
    const dv = new DataView(buf.buffer);
    buf[0] = 5;
    buf[1] = buttons;
    dv.setUint16(2, Math.max(0, x), false);
    dv.setUint16(4, Math.max(0, y), false);
    wsRef.current.send(buf);
  };

  const handleKey = (e: React.KeyboardEvent<HTMLCanvasElement>, down: boolean) => {
    if (!interactiveRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    e.preventDefault();
    let ks = 0;
    if (e.key === "Enter") ks = 0xff0d;
    else if (e.key === "Backspace") ks = 0xff08;
    else if (e.key === "Tab") ks = 0xff09;
    else if (e.key === "Escape") ks = 0xff1b;
    else if (e.key.length === 1) ks = e.key.codePointAt(0) ?? 0;
    if (!ks) return;
    const buf = new Uint8Array(8);
    const dv = new DataView(buf.buffer);
    buf[0] = 4;
    buf[1] = down ? 1 : 0;
    dv.setUint32(4, ks, false);
    wsRef.current.send(buf);
  };

  return (
    <div className="rfb-wrap" data-testid="rfb-viewer">
      <div className="rfb-meta">
        <span className="rfb-status" data-testid="rfb-stream-status">
          <span className={`dot-mini ${framesReceived > 0 ? "ok" : ""}`} />
          RFB · {status}
        </span>
        <span
          className={`rfb-mode-pill ${interactive ? "unlocked" : "locked"}`}
          data-testid="rfb-input-state"
        >
          {interactive ? "INPUT UNLOCKED · 人工输入已解锁" : "VIEW ONLY · 宿主只读锁定"}
        </span>
      </div>
      <div className={`rfb-stage ${interactive ? "interactive" : "readonly"}`}>
        <canvas
          ref={canvasRef}
          width={dims.w}
          height={dims.h}
          tabIndex={0}
          data-testid="rfb-canvas"
          data-frames={framesReceived}
          className={interactive ? "rfb-canvas interactive" : "rfb-canvas readonly"}
          onMouseDown={(e) => {
            e.currentTarget.focus();
            sendPointer(e, 1);
          }}
          onMouseUp={(e) => sendPointer(e, 0)}
          onMouseMove={(e) => sendPointer(e, e.buttons & 1)}
          onKeyDown={(e) => handleKey(e, true)}
          onKeyUp={(e) => handleKey(e, false)}
        />
      </div>
    </div>
  );
};
