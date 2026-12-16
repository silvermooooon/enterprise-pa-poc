import dns from "node:dns/promises";
import net from "node:net";

export type WebSearchMode = "openai_responses_native" | "browser_fallback" | "mock_native";

export interface WebSearchResultItem {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  published_at?: string;
}

export interface WebFetchResponse {
  ok: boolean;
  url: string;
  final_url: string;
  domain: string;
  title: string;
  content_type: string;
  fetched_at: string;
  total_lines: number;
  excerpt: string;
  content: string;
  latency_ms: number;
  error?: string;
  error_code?: "SSRF_BLOCKED" | "INVALID_URL" | "FETCH_ERROR" | "TIMEOUT";
}

export interface WebFetchOptions {
  url: string;
  max_chars?: number;
  signal?: AbortSignal;
  /** 'mock' serves deterministic offline fixtures AFTER passing full SSRF validation. */
  defaultMode?: "live" | "mock";
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_FETCH_BYTES = 2 * 1024 * 1024; // 2 MiB hard body cap
const MAX_REDIRECT_HOPS = 5;

const TRACKING_QUERY_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "utm_id",
  "utm_name",
  "fbclid",
  "gclid",
]);

export function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function sanitizeSearchUrl(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const toDelete: string[] = [];
    u.searchParams.forEach((_v, k) => {
      if (TRACKING_QUERY_PARAMS.has(k.toLowerCase())) {
        toDelete.push(k);
      }
    });
    for (const k of toDelete) {
      u.searchParams.delete(k);
    }
    return u.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Strip tracking query parameters (e.g. ?utm_source=openai / &utm_source=openai)
 * from inline HTTP(S) URLs embedded in Markdown or plain text responses while
 * preserving balanced parentheses and trailing sentence punctuation.
 */
export function sanitizeUrlsInText(text: string): string {
  if (!text || !/https?:\/\//i.test(text)) return text;
  return text.replace(/https?:\/\/[^\s<>"'`\[\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi, (match) => {
    // Stop at the first unbalanced ')' (e.g., closing a Markdown [label](url) link)
    let depth = 0;
    let cutIdx = match.length;
    for (let i = 0; i < match.length; i++) {
      const ch = match[i];
      if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        if (depth === 0) {
          cutIdx = i;
          break;
        }
        depth--;
      }
    }
    let urlPart = match.slice(0, cutIdx);
    let suffix = match.slice(cutIdx);
    while (urlPart.length > 0 && /[.,;:!?]$/.test(urlPart)) {
      suffix = urlPart.slice(-1) + suffix;
      urlPart = urlPart.slice(0, -1);
    }
    return sanitizeSearchUrl(urlPart) + suffix;
  });
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

// ============================================================================
// Strict SSRF Defense (IPv4 + IPv6 + NAT64 + RFC2765 + Teredo + 6to4 + DNS + Redirects)
// ============================================================================

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isBlockedIpv4(ip: string): boolean {
  const oct = parseIpv4Octets(ip);
  if (!oct) return true;
  const [a, b] = oct;
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0 && oct[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && oct[2] === 2) return true; // TEST-NET-1
  // Note: 198.18.0.0/15 is intentionally NOT blocked on DNS results because macOS TUN proxies (Clash/Surge fake-ip)
  // map public internet hostnames into 198.18.0.0/15. All RFC1918/loopback/link-local/IMDS/CGNAT/multicast remain blocked.
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

function expandIpv6(raw: string): number[] | null {
  let addr = raw.toLowerCase().replace(/%.+$/, ""); // strip zone id
  // Handle IPv4-embedded suffix (e.g. ::ffff:127.0.0.1, ::ffff:0:127.0.0.1, 64:ff9b::127.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const sides = addr.split("::");
  if (sides.length > 2) return null;
  const left = sides[0] ? sides[0].split(":").filter(Boolean) : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (sides.length === 1 && missing !== 0) return null;
  if (sides.length === 2 && missing < 0) return null;

  const full = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const words: number[] = [];
  for (const w of full) {
    if (!/^[0-9a-f]{1,4}$/.test(w)) return null;
    words.push(Number.parseInt(w, 16));
  }
  return words;
}

export function isPrivateOrReservedIPv6(ip: string): boolean {
  const words = expandIpv6(ip);
  if (!words) return true;

  // :: (unspecified)
  if (words.every((w) => w === 0)) return true;
  // ::1 (loopback)
  if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true;

  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  const isV4MappedOrCompat =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    (words[5] === 0xffff || words[5] === 0x0000);
  if (isV4MappedOrCompat) {
    const a = (words[6] >> 8) & 0xff;
    const b = words[6] & 0xff;
    const c = (words[7] >> 8) & 0xff;
    const d = words[7] & 0xff;
    return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
  }

  // RFC 2765 IPv4-translated ::ffff:0:0:0/96 (e.g. ::ffff:0:127.0.0.1)
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
    return true;
  }

  // RFC 6052 Well-Known NAT64 64:ff9b::/96 & RFC 8215 Local-Use NAT64 64:ff9b:1::/48
  if (words[0] === 0x0064 && words[1] === 0xff9b) {
    if (words[2] === 0x0001) return true;
    if (words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) return true;
  }

  // RFC 6666 Discard-Only 100::/64
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true;

  // Teredo 2001::/32
  if (words[0] === 0x2001 && words[1] === 0x0000) return true;
  // RFC 5180 Benchmarking 2001:2::/48
  if (words[0] === 0x2001 && words[1] === 0x0002 && words[2] === 0x0000) return true;
  // RFC 3849 Documentation 2001:db8::/32
  if (words[0] === 0x2001 && words[1] === 0x0db8) return true;
  // 6to4 2002::/16 (legacy tunnel, block entire range for SSRF safety)
  if (words[0] === 0x2002) return true;

  // Unique local fc00::/7 (fc00..fdff)
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 (fe80..febf)
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  // Site-local deprecated fec0::/10
  if ((words[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((words[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "");
  const kind = net.isIP(clean);
  if (kind === 4) {
    return isBlockedIpv4(clean);
  }
  if (kind === 6) {
    return isPrivateOrReservedIPv6(clean);
  }
  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host === "instance-data"
  ) {
    return true;
  }
  if (net.isIP(host) !== 0) {
    return isBlockedIp(host);
  }
  return false;
}

const KNOWN_MOCK_FIXTURE_HOSTS = new Set([
  "poe2.qq.com",
  "www.caimogu.cc",
  "caimogu.cc",
  "nga.178.com",
  "example.com",
  "docs.enterprise-pa.example",
]);

export async function validatePublicUrl(
  rawUrl: string,
  opts?: { allowOfflineMockFixture?: boolean },
): Promise<{ ok: true; url: URL } | { ok: false; error_code: "INVALID_URL" | "SSRF_BLOCKED"; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? "").trim());
  } catch {
    return { ok: false, error_code: "INVALID_URL", error: `Invalid URL: ${rawUrl}` };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error_code: "INVALID_URL",
      error: `Unsupported URL scheme "${parsed.protocol}" (only http: and https: are allowed)`,
    };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error_code: "INVALID_URL", error: "Credentials in URL are not allowed" };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) {
    return { ok: false, error_code: "INVALID_URL", error: "URL missing hostname" };
  }

  if (isBlockedHostname(host)) {
    return {
      ok: false,
      error_code: "SSRF_BLOCKED",
      error: `SSRF blocked: private, loopback, or local host "${host}" is forbidden`,
    };
  }

  if (net.isIP(host) === 0) {
    try {
      const records = await dns.lookup(host, { all: true, verbatim: true });
      if (!records || records.length === 0) {
        if (opts?.allowOfflineMockFixture && KNOWN_MOCK_FIXTURE_HOSTS.has(host)) {
          return { ok: true, url: parsed };
        }
        return {
          ok: false,
          error_code: "SSRF_BLOCKED",
          error: `DNS lookup returned no addresses for "${host}"`,
        };
      }
      for (const rec of records) {
        if (isBlockedIp(rec.address)) {
          return {
            ok: false,
            error_code: "SSRF_BLOCKED",
            error: `SSRF blocked: host "${host}" resolved to private/loopback IP ${rec.address}`,
          };
        }
      }
    } catch (err) {
      if (opts?.allowOfflineMockFixture && KNOWN_MOCK_FIXTURE_HOSTS.has(host)) {
        return { ok: true, url: parsed };
      }
      return {
        ok: false,
        error_code: "SSRF_BLOCKED",
        error: `DNS resolution failed for "${host}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { ok: true, url: parsed };
}

// ============================================================================
// Deterministic Offline Mock Pages for web_fetch (only when defaultMode === 'mock')
// ============================================================================

const MOCK_PAGES: Record<string, { title: string; content: string }> = {
  "https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202612/994289.shtml": {
    title: "《流放之路：降临》拾取宠物功能调整及退款回调官方公告 - 流放之路官网",
    content: [
      "# 《流放之路：降临》拾取宠物功能调整及退款回调官方公告",
      "",
      "发布日期：2026-12-08  来源：流放之路国服运营团队 (poe2.qq.com)",
      "",
      "## 一、本次退款回调的核心调整",
      "1. 针对近期拾取宠物功能争议，运营团队已开启全量退款与数据回调通道。",
      "2. 已提交退款并完成回调的账号，对应拾取宠物的付费购买记录及功能权限将同步回收。",
      "3. 后续《流放之路：降临》（PoE2）的拾取便利性将按照新版公平方案统一优化，不再售卖破坏平衡的付费拾取特权。",
      "",
      "## 二、关于《流放之路1》抽到的「宠物升级卷轴」能否在 PoE2 使用",
      "1. **不能在《流放之路2》中直接使用**：一代中通过活动或抽奖获得的「宠物升级卷轴」属于《流放之路1》国服专属功能道具，未纳入 PoE2 跨代道具互通清单。",
      "2. **退款回调后的资产处理**：",
      "   - 若你在 PoE1 背包中仍有**未使用**的宠物升级卷轴：道具继续保留在《流放之路1》账号内，可在 PoE1 中按原规则使用，但无法转移或兑换为 PoE2 道具。",
      "   - 若你此前已将卷轴用于某只宠物，且该宠物在本次回调中被**退款/回退**：与拾取升级相关的付费权益会随退款同步撤销，具体返还/补偿以页面登记结果为准。",
      "3. **外观继承不受影响**：符合跨代互通条件的常规外观宠物（仅装饰效果），在两代资源适配完成后仍可在 PoE2 藏身处与角色外观中正常召唤展示。",
      "",
      "## 三、玩家操作建议",
      "- 请在退款截止时间前登录官网退款登记页核对你的订单与一代宠物状态。",
      "- 如对已消耗卷轴的补偿存在疑问，可通过腾讯客服工单提供区服与角色 ID 复核。",
    ].join("\n"),
  },
  "https://www.caimogu.cc/post/2535853.html": {
    title: "流放之路2 退款回调后，流放1抽的宠物升级卷轴还能用吗？实测与公告解读 - 踩蘑菇社区",
    content: [
      "# 流放之路2 退款回调后，流放1抽的宠物升级卷轴还能用吗？实测与公告解读",
      "",
      "作者：瓦尔克拉斯老玩家  更新时间：2026-12-09",
      "",
      "## 结论先行",
      "- **直接回答：不能在流放之路 2 里使用。**",
      "- 一代抽到的「宠物升级卷轴」是 PoE1 国服特色拾取系统专属道具，PoE2 目前并不支持消耗该卷轴。",
      "- 退款回调之后，官方进一步回收了争议拾取宠物的付费权限，因此无论是否退款，一代卷轴都不会跨代变成二代拾取宠物升级券。",
    ].join("\n"),
  },
  "https://example.com/": {
    title: "Example Domain",
    content:
      "# Example Domain\n\nThis domain is for use in illustrative examples in documents. You may use this domain in literature without prior coordination or asking for permission.\n",
  },
};

// ============================================================================
// Lightweight HTTP web_fetch (SSRF-Hardened, GBK/GB18030-Aware, Zero Chromium)
// ============================================================================

function detectCharset(contentType: string, rawBytes: Uint8Array): string {
  const normalize = (cs: string): string => {
    const low = cs.trim().toLowerCase().replace(/^["']|["']$/g, "");
    if (low === "gbk" || low === "gb2312" || low === "gb_2312" || low === "gb_2312-80" || low === "cp936" || low === "x-gbk") {
      return "gb18030";
    }
    return low || "utf-8";
  };

  const ctMatch = /charset\s*=\s*([^\s;]+)/i.exec(contentType);
  if (ctMatch) return normalize(ctMatch[1]);

  const headSlice = Buffer.from(rawBytes.subarray(0, Math.min(rawBytes.length, 4096))).toString("latin1");
  const metaCharset = /<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(headSlice);
  if (metaCharset) return normalize(metaCharset[1]);

  return "utf-8";
}

function decodeBytes(rawBytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(rawBytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
  }
}

function extractReadableHtml(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  let body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  body = body
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => {
      const hashes = "#".repeat(Math.max(1, Math.min(6, Number(lvl) || 2)));
      return `\n\n${hashes} ${inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}\n`;
    })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `\n- ${inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}`)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|tr|blockquote|header|footer|dd|dt|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(body);
  const cleanedLines = decoded
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0));

  const text = cleanedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title, text };
}

async function readResponseWithCap(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) {
    const ab = await res.arrayBuffer();
    return new Uint8Array(ab.slice(0, maxBytes));
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function webFetch(opts: WebFetchOptions): Promise<WebFetchResponse> {
  const startMs = Date.now();
  const rawUrl = sanitizeSearchUrl(String(opts.url ?? "").trim());
  const maxChars = Math.max(500, Math.min(50_000, Number(opts.max_chars ?? 12_000) || 12_000));
  const fetchedAt = new Date().toISOString();
  const isMock = opts.defaultMode === "mock";

  // 1. SSRF validation ALWAYS runs FIRST — even in mock mode!
  const check = await validatePublicUrl(rawUrl, { allowOfflineMockFixture: isMock });
  if (!check.ok) {
    return {
      ok: false,
      url: rawUrl,
      final_url: rawUrl,
      domain: extractDomain(rawUrl),
      title: "",
      content_type: "",
      fetched_at: fetchedAt,
      total_lines: 0,
      excerpt: "",
      content: "",
      latency_ms: Date.now() - startMs,
      error: check.error,
      error_code: check.error_code,
    };
  }

  // 2. Deterministic offline mock fixtures (after passing SSRF checks!)
  if (isMock) {
    const normalizedUrl = check.url.toString();
    const direct = MOCK_PAGES[normalizedUrl] ?? MOCK_PAGES[rawUrl];
    const domain = check.url.hostname.toLowerCase();
    const fallbackMock =
      direct ??
      (domain.includes("poe2.qq.com")
        ? MOCK_PAGES["https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202612/994289.shtml"]
        : domain.includes("caimogu.cc")
          ? MOCK_PAGES["https://www.caimogu.cc/post/2535853.html"]
          : {
              title: `${domain} — Web Document`,
              content: `# ${domain}\n\nFetched deterministic preview content for ${normalizedUrl}.\n\n- Domain: ${domain}\n- Status: OK\n`,
            });
    const fullText = fallbackMock.content;
    const capped = fullText.length > maxChars ? `${fullText.slice(0, maxChars)}\n…(truncated)` : fullText;
    const totalLines = fullText ? fullText.split("\n").length : 0;
    return {
      ok: true,
      url: rawUrl,
      final_url: normalizedUrl,
      domain,
      title: fallbackMock.title,
      content_type: "text/html; charset=utf-8",
      fetched_at: fetchedAt,
      total_lines: totalLines,
      excerpt: capped.replace(/\s+/g, " ").slice(0, 360),
      content: capped,
      latency_ms: Math.max(15, Date.now() - startMs),
    };
  }

  // 3. Live HTTP fetch with manual redirect hopping & SSRF re-validation on EVERY hop
  let currentUrl = check.url;
  const timeoutSig = AbortSignal.timeout(15_000);
  const combinedSig = opts.signal ? AbortSignal.any([opts.signal, timeoutSig]) : timeoutSig;

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const res = await fetch(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        signal: combinedSig,
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc) {
          return {
            ok: false,
            url: rawUrl,
            final_url: currentUrl.toString(),
            domain: currentUrl.hostname.toLowerCase(),
            title: "",
            content_type: res.headers.get("content-type") ?? "",
            fetched_at: fetchedAt,
            total_lines: 0,
            excerpt: "",
            content: "",
            latency_ms: Date.now() - startMs,
            error: `HTTP ${res.status} redirect missing Location header`,
            error_code: "FETCH_ERROR",
          };
        }
        if (hop === MAX_REDIRECT_HOPS) {
          return {
            ok: false,
            url: rawUrl,
            final_url: currentUrl.toString(),
            domain: currentUrl.hostname.toLowerCase(),
            title: "",
            content_type: "",
            fetched_at: fetchedAt,
            total_lines: 0,
            excerpt: "",
            content: "",
            latency_ms: Date.now() - startMs,
            error: `Too many redirects (>${MAX_REDIRECT_HOPS})`,
            error_code: "FETCH_ERROR",
          };
        }
        const nextHref = new URL(loc, currentUrl).toString();
        const hopCheck = await validatePublicUrl(nextHref);
        if (!hopCheck.ok) {
          return {
            ok: false,
            url: rawUrl,
            final_url: nextHref,
            domain: extractDomain(nextHref),
            title: "",
            content_type: "",
            fetched_at: fetchedAt,
            total_lines: 0,
            excerpt: "",
            content: "",
            latency_ms: Date.now() - startMs,
            error: `Redirect ${hopCheck.error}`,
            error_code: hopCheck.error_code,
          };
        }
        currentUrl = hopCheck.url;
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return {
          ok: false,
          url: rawUrl,
          final_url: currentUrl.toString(),
          domain: currentUrl.hostname.toLowerCase(),
          title: "",
          content_type: res.headers.get("content-type") ?? "",
          fetched_at: fetchedAt,
          total_lines: 0,
          excerpt: "",
          content: "",
          latency_ms: Date.now() - startMs,
          error: `HTTP ${res.status} ${res.statusText}`,
          error_code: "FETCH_ERROR",
        };
      }

      const contentType = res.headers.get("content-type") ?? "text/plain; charset=utf-8";
      const rawBytes = await readResponseWithCap(res, MAX_FETCH_BYTES);
      const charset = detectCharset(contentType, rawBytes);
      const decoded = decodeBytes(rawBytes, charset);

      const isHtml =
        /text\/html|application\/xhtml/i.test(contentType) ||
        /<html[\s>]|<!doctype\s+html/i.test(decoded.slice(0, 512));
      const extracted = isHtml ? extractReadableHtml(decoded) : { title: currentUrl.hostname, text: decoded.trim() };
      const fullText = extracted.text;
      const totalLines = fullText ? fullText.split("\n").length : 0;
      const content = fullText.length > maxChars ? `${fullText.slice(0, maxChars)}\n…(truncated)` : fullText;
      const excerpt = content.replace(/\s+/g, " ").slice(0, 380);

      return {
        ok: true,
        url: rawUrl,
        final_url: currentUrl.toString(),
        domain: currentUrl.hostname.toLowerCase(),
        title: extracted.title || currentUrl.hostname,
        content_type: contentType,
        fetched_at: fetchedAt,
        total_lines: totalLines,
        excerpt,
        content,
        latency_ms: Date.now() - startMs,
      };
    }
  } catch (err) {
    const isTimeout =
      (err instanceof Error && (err.name === "TimeoutError" || /timeout/i.test(err.message))) ||
      timeoutSig.aborted;
    return {
      ok: false,
      url: rawUrl,
      final_url: currentUrl.toString(),
      domain: currentUrl.hostname.toLowerCase(),
      title: "",
      content_type: "",
      fetched_at: fetchedAt,
      total_lines: 0,
      excerpt: "",
      content: "",
      latency_ms: Date.now() - startMs,
      error: err instanceof Error ? err.message : String(err),
      error_code: isTimeout ? "TIMEOUT" : "FETCH_ERROR",
    };
  }

  return {
    ok: false,
    url: rawUrl,
    final_url: currentUrl.toString(),
    domain: currentUrl.hostname.toLowerCase(),
    title: "",
    content_type: "",
    fetched_at: fetchedAt,
    total_lines: 0,
    excerpt: "",
    content: "",
    latency_ms: Date.now() - startMs,
    error: "Unexpected fetch termination",
    error_code: "FETCH_ERROR",
  };
}
