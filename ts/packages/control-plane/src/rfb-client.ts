/**
 * Pure TypeScript RFB 3.8 WebSocket Client (Node 22 WebSocket).
 * Used both by automated verification (verify_06) to assert real non-blank rendered
 * Chromium frames and simulate human mouse/keyboard takeover over the host RFB gate.
 */
export interface RFBFrameStats {
  width: number;
  height: number;
  bytesReceived: number;
  rectsReceived: number;
  nonBlankPixels: number;
  uniqueColors: number;
}

export class RFBClient {
  private ws: WebSocket | null = null;
  private rxBuf = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  public width = 0;
  public height = 0;
  public framebuffer: Uint8Array = new Uint8Array(0);
  private totalBytes = 0;
  private closed = false;

  constructor(public readonly wsUrl: string) {}

  async connect(timeoutMs = 10_000): Promise<{ width: number; height: number; name: string }> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, "binary");
      ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`RFB connect timeout: ${this.wsUrl}`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`RFB ws error: ${String(e)}`));
      });
      ws.addEventListener("message", (ev) => {
        const chunk = Buffer.from(ev.data as ArrayBuffer);
        this.totalBytes += chunk.length;
        this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
        const list = this.waiters.splice(0, this.waiters.length);
        for (const w of list) w();
      });
      ws.addEventListener("close", () => {
        this.closed = true;
        const list = this.waiters.splice(0, this.waiters.length);
        for (const w of list) w();
      });
    });

    // 1. Server ProtocolVersion (12 bytes: "RFB 003.008\n")
    const ver = (await this.readExact(12)).toString("ascii");
    if (!ver.startsWith("RFB ")) {
      throw new Error(`Invalid RFB banner: ${JSON.stringify(ver)}`);
    }
    this.sendBytes(Buffer.from("RFB 003.008\n", "ascii"));

    // 2. Security Types
    const numSec = (await this.readExact(1))[0];
    if (numSec === 0) {
      const reasonLen = (await this.readExact(4)).readUInt32BE(0);
      const reason = (await this.readExact(reasonLen)).toString("utf8");
      throw new Error(`RFB security rejected: ${reason}`);
    }
    const secTypes = await this.readExact(numSec);
    if (!secTypes.includes(1)) {
      throw new Error(`RFB server does not support SecurityType None (1): ${[...secTypes].join(",")}`);
    }
    this.sendBytes(Buffer.from([1]));

    // 3. SecurityResult (4 bytes, 0 = OK)
    const secResult = (await this.readExact(4)).readUInt32BE(0);
    if (secResult !== 0) {
      throw new Error(`RFB SecurityResult failed: ${secResult}`);
    }

    // 4. ClientInit (shared=1)
    this.sendBytes(Buffer.from([1]));

    // 5. ServerInit (24 bytes + desktop name)
    const init = await this.readExact(24);
    this.width = init.readUInt16BE(0);
    this.height = init.readUInt16BE(2);
    const nameLen = init.readUInt32BE(20);
    const name = (await this.readExact(nameLen)).toString("utf8");
    this.framebuffer = new Uint8Array(this.width * this.height * 4);

    // 6. SetPixelFormat: 32bpp, depth 24, little-endian, true-color, R@16 G@8 B@0
    const spf = Buffer.alloc(20);
    spf[0] = 0; // SetPixelFormat
    spf[4] = 32; // bits-per-pixel
    spf[5] = 24; // depth
    spf[6] = 0; // big-endian = false
    spf[7] = 1; // true-colour = true
    spf.writeUInt16BE(255, 8); // red-max
    spf.writeUInt16BE(255, 10); // green-max
    spf.writeUInt16BE(255, 12); // blue-max
    spf[14] = 16; // red-shift
    spf[15] = 8; // green-shift
    spf[16] = 0; // blue-shift
    this.sendBytes(spf);

    // 7. SetEncodings: Raw (0) only for deterministic pixel inspection
    const se = Buffer.alloc(8);
    se[0] = 2; // SetEncodings
    se.writeUInt16BE(1, 2); // 1 encoding
    se.writeInt32BE(0, 4); // Raw encoding
    this.sendBytes(se);

    return { width: this.width, height: this.height, name };
  }

  async captureFrame(timeoutMs = 8000): Promise<RFBFrameStats> {
    const req = Buffer.alloc(10);
    req[0] = 3; // FramebufferUpdateRequest
    req[1] = 0; // incremental = 0 (full frame)
    req.writeUInt16BE(0, 2);
    req.writeUInt16BE(0, 4);
    req.writeUInt16BE(this.width, 6);
    req.writeUInt16BE(this.height, 8);
    this.sendBytes(req);

    const deadline = Date.now() + timeoutMs;
    let rectsReceived = 0;

    while (Date.now() < deadline) {
      const msgType = (await this.readExact(1, deadline - Date.now()))[0];
      if (msgType === 0) {
        // FramebufferUpdate
        await this.readExact(1, deadline - Date.now()); // padding
        const numRects = (await this.readExact(2, deadline - Date.now())).readUInt16BE(0);
        for (let i = 0; i < numRects; i++) {
          const hdr = await this.readExact(12, deadline - Date.now());
          const rx = hdr.readUInt16BE(0);
          const ry = hdr.readUInt16BE(2);
          const rw = hdr.readUInt16BE(4);
          const rh = hdr.readUInt16BE(6);
          const enc = hdr.readInt32BE(8);
          if (enc !== 0) {
            throw new Error(`Unexpected RFB encoding ${enc}`);
          }
          const pixelBytes = await this.readExact(rw * rh * 4, deadline - Date.now());
          for (let row = 0; row < rh; row++) {
            const dstRow = (ry + row) * this.width * 4 + rx * 4;
            const srcRow = row * rw * 4;
            this.framebuffer.set(pixelBytes.subarray(srcRow, srcRow + rw * 4), dstRow);
          }
          rectsReceived++;
        }
        break;
      } else if (msgType === 1) {
        // SetColourMapEntries
        await this.readExact(3, deadline - Date.now());
        const n = (await this.readExact(2, deadline - Date.now())).readUInt16BE(0);
        await this.readExact(n * 6, deadline - Date.now());
      } else if (msgType === 2) {
        // Bell
      } else if (msgType === 3) {
        // ServerCutText
        await this.readExact(3, deadline - Date.now());
        const len = (await this.readExact(4, deadline - Date.now())).readUInt32BE(0);
        await this.readExact(len, deadline - Date.now());
      }
    }

    // Compute non-blank pixel count and unique color count (sampling every 4th pixel for speed)
    let nonBlankPixels = 0;
    const colors = new Set<number>();
    for (let i = 0; i < this.framebuffer.length; i += 16) {
      const b = this.framebuffer[i];
      const g = this.framebuffer[i + 1];
      const r = this.framebuffer[i + 2];
      const rgb = (r << 16) | (g << 8) | b;
      if (rgb !== 0) nonBlankPixels++;
      if (colors.size < 256) colors.add(rgb);
    }
    return {
      width: this.width,
      height: this.height,
      bytesReceived: this.totalBytes,
      rectsReceived,
      nonBlankPixels,
      uniqueColors: colors.size,
    };
  }

  sendPointer(x: number, y: number, buttonMask: number): void {
    const buf = Buffer.alloc(6);
    buf[0] = 5; // PointerEvent
    buf[1] = buttonMask;
    buf.writeUInt16BE(Math.max(0, Math.round(x)), 2);
    buf.writeUInt16BE(Math.max(0, Math.round(y)), 4);
    this.sendBytes(buf);
  }

  async clickAt(x: number, y: number): Promise<void> {
    this.sendPointer(x, y, 0);
    await new Promise((r) => setTimeout(r, 40));
    this.sendPointer(x, y, 1);
    await new Promise((r) => setTimeout(r, 60));
    this.sendPointer(x, y, 0);
    await new Promise((r) => setTimeout(r, 60));
  }

  sendKey(keysym: number, down: boolean): void {
    const buf = Buffer.alloc(8);
    buf[0] = 4; // KeyEvent
    buf[1] = down ? 1 : 0;
    buf.writeUInt32BE(keysym >>> 0, 4);
    this.sendBytes(buf);
  }

  async pressKey(keysym: number): Promise<void> {
    this.sendKey(keysym, true);
    await new Promise((r) => setTimeout(r, 25));
    this.sendKey(keysym, false);
    await new Promise((r) => setTimeout(r, 25));
  }

  async typeText(text: string): Promise<void> {
    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      if (ch === "\n" || ch === "\r") {
        await this.pressKey(0xff0d); // Return
      } else if (ch === "\t") {
        await this.pressKey(0xff09); // Tab
      } else {
        await this.pressKey(code);
      }
    }
  }

  close(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  private sendBytes(buf: Buffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("RFB WebSocket is not open");
    }
    this.ws.send(buf);
  }

  private async readExact(n: number, timeoutMs = 8000): Promise<Buffer> {
    const deadline = Date.now() + Math.max(100, timeoutMs);
    while (this.rxBuf.length < n) {
      if (this.closed) {
        throw new Error(`RFB stream closed before reading ${n} bytes (had ${this.rxBuf.length})`);
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(`RFB readExact(${n}) timed out (had ${this.rxBuf.length})`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(rem, 200));
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    const out = this.rxBuf.subarray(0, n);
    this.rxBuf = this.rxBuf.subarray(n);
    return out;
  }
}
