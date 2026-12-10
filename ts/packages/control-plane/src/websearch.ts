import dns from "node:dns/promises";
import net from "node:net";

export interface WebSearchResultItem {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  published_at?: string;
}

export type WebSearchProviderName =
  | "openai_web_search"
  | "bing_rss"
  | "brave"
  | "tavily"
  | "searxng"
  | "hybrid"
  | "mock";

export interface WebSearchResponse {
  ok: boolean;
  provider: WebSearchProviderName;
  query: string;
  latency_ms: number;
  results: WebSearchResultItem[];
  summary_hint?: string;
  error?: string;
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

export interface WebSearchOptions {
  query: string;
  max_results?: number;
  freshness?: string;
  language?: string;
  signal?: AbortSignal;
  /** Hint from caller (e.g. 'mock' when harness uses MockLLMProvider). Env WEB_SEARCH_PROVIDER overrides if set. */
  defaultMode?: "auto" | "mock";
}

export interface WebFetchOptions {
  url: string;
  max_chars?: number;
  signal?: AbortSignal;
  /** Hint from caller (e.g. 'mock' when harness uses MockLLMProvider). Env WEB_SEARCH_PROVIDER overrides if set. */
  defaultMode?: "auto" | "mock";
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_FETCH_BYTES = 2 * 1024 * 1024; // 2 MiB hard body cap
const MAX_REDIRECT_HOPS = 5;

function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function normalizeUrlForDedup(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const p = u.pathname.replace(/\/+$/, "") || "/";
    return `${host}${p}${u.search}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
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
// Strict SSRF Defense (IPv4 + IPv6 + IPv4-mapped IPv6 + DNS + Redirect Hops)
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
  // Handle IPv4-embedded suffix (e.g. ::ffff:127.0.0.1)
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

export function isBlockedIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "");
  const kind = net.isIP(clean);
  if (kind === 4) {
    return isBlockedIpv4(clean);
  }
  if (kind === 6) {
    const words = expandIpv6(clean);
    if (!words) return true;
    const isAllZero = words.every((w) => w === 0);
    if (isAllZero) return true; // ::
    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (isLoopback) return true; // ::1
    // IPv4-mapped ::ffff:a.b.c.d or IPv4-compatible ::a.b.c.d
    const isV4Mapped =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      (words[5] === 0xffff || words[5] === 0x0000);
    if (isV4Mapped) {
      const a = (words[6] >> 8) & 0xff;
      const b = words[6] & 0xff;
      const c = (words[7] >> 8) & 0xff;
      const d = words[7] & 0xff;
      return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
    }
    // Unique local fc00::/7 (fc00..fdff)
    if ((words[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 (fe80..febf)
    if ((words[0] & 0xffc0) === 0xfe80) return true;
    // Site-local deprecated fec0::/10
    if ((words[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((words[0] & 0xff00) === 0xff00) return true;
    // 6to4 2002::/16 containing private IPv4
    if (words[0] === 0x2002) {
      const a = (words[1] >> 8) & 0xff;
      const b = words[1] & 0xff;
      const c = (words[2] >> 8) & 0xff;
      const d = words[2] & 0xff;
      if (isBlockedIpv4(`${a}.${b}.${c}.${d}`)) return true;
    }
    return false;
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

  // Always resolve DNS (unless IP literal was already checked above) and verify EVERY resolved IP is public unicast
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
// Deterministic Mock Fixtures (Offline & Zero-Network Reproducible Tests)
// ============================================================================

const POE2_SEARCH_FIXTURES: WebSearchResultItem[] = [
  {
    title: "《流放之路：降临》拾取宠物功能调整及退款回调官方公告",
    url: "https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202612/994289.shtml",
    domain: "poe2.qq.com",
    snippet:
      "腾讯国服官方公告明确说明：拾取宠物退款回调处理完成后，若玩家申请了拾取宠物退款，相关宠物及附带权益将被回收；流放之路1中抽到的宠物升级卷轴属于一代国服专属拾取宠物升级道具，在《流放之路：降临》（PoE2）中不可直接用于二代宠物升级，但未退款且符合互通条件的基础外观宠物仍按继承规则同步。",
    published_at: "2026-12-08",
  },
  {
    title: "流放之路2 退款回调后，流放1抽的宠物升级卷轴还能用吗？实测与公告解读",
    url: "https://www.caimogu.cc/post/2535853.html",
    domain: "www.caimogu.cc",
    snippet:
      "社区玩家结合12月最新退款回调公告实测整理：1) PoE1 抽到的宠物升级卷轴（将普通拾取宠升为高级拾取宠）目前仅限《流放之路1》生效，无法在 PoE2 里直接使用；2) 如果在 PoE1 已使用卷轴升级但本次参与了退款回调，对应升级状态会随退款回退；3) PoE2 后续拾取能力将按官方新版方案统一调整。",
    published_at: "2026-12-09",
  },
  {
    title: "《流放之路：降临》一代资产互通与宠物继承规则 FAQ",
    url: "https://poe2.qq.com/webplat/info/news_version3/61550/61917/61918/m22869/202611/991042.shtml",
    domain: "poe2.qq.com",
    snippet:
      "官方 FAQ 指出：一代商城购买的常规装饰类宠物与仓库页将逐步同步至《流放之路：降临》，但一代国服特有的功能型道具（含宠物升级卷轴、限时体验卡等）不直接跨代继承为二代可用道具。",
    published_at: "2026-11-28",
  },
  {
    title: "【流放之路2国服】关于拾取宠物退款回调与一代宠物升级卷轴的客服回复汇总",
    url: "https://nga.178.com/read.php?tid=42981234",
    domain: "nga.178.com",
    snippet:
      "多位玩家向客服工单核实：最新退款回调后，一代仓库里尚未消耗的宠物升级卷轴仍保留在 PoE1 账号内，不会自动转换为 PoE2 卷轴或点数；若此前已绑定至退款宠物，则以公告补偿方案为准。",
    published_at: "2026-12-09",
  },
];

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
      "",
      "## 实测情况汇总",
      "1. 未消耗的卷轴：仍然安静躺在 PoE1 商城背包里，PoE2 客户端内不可见。",
      "2. 已用来升级普通宠物的卷轴：在 PoE1 里依旧保留效果；在 PoE2 里即使宠物外观互通，也只作为纯装饰宠物跟随，不继承一代拾取升级功能。",
      "3. 参与退款回调的账号：退款部分按订单原路退回，已回调宠物不再拥有拾取特权。",
    ].join("\n"),
  },
  "https://example.com/": {
    title: "Example Domain",
    content:
      "# Example Domain\n\nThis domain is for use in illustrative examples in documents. You may use this domain in literature without prior coordination or asking for permission.\n",
  },
};

function isPoe2Query(q: string): boolean {
  return /流放之路|poe\s*2|宠物升级卷轴|拾取宠物|退款回调|caimogu/i.test(q);
}

function buildMockSearchResponse(query: string, maxResults: number, startMs: number): WebSearchResponse {
  const limit = Math.max(1, Math.min(10, maxResults));
  if (isPoe2Query(query)) {
    const results = POE2_SEARCH_FIXTURES.slice(0, limit);
    return {
      ok: true,
      provider: "mock",
      query,
      latency_ms: Math.max(12, Date.now() - startMs),
      results,
      summary_hint:
        "官方公告（poe2.qq.com）与社区实测（caimogu.cc）一致确认：流放之路1抽到的宠物升级卷轴属于一代国服专属道具，在流放之路2最新退款回调后不能在PoE2中使用，仅可保留在PoE1内；外观宠物按常规互通规则仅展示外观。",
    };
  }
  const cleanQ = query.trim() || "enterprise personal agent";
  const slug = encodeURIComponent(cleanQ.slice(0, 48));
  const generic: WebSearchResultItem[] = [
    {
      title: `${cleanQ} — 官方文档与最新规则汇总`,
      url: `https://example.com/docs/${slug}`,
      domain: "example.com",
      snippet: `关于「${cleanQ}」的权威说明、最新变更记录与核心结论摘要。`,
      published_at: "2026-12-09",
    },
    {
      title: `${cleanQ} 深度解析与实测对比`,
      url: `https://docs.enterprise-pa.example/guides/${slug}`,
      domain: "docs.enterprise-pa.example",
      snippet: `针对「${cleanQ}」整理的关键数据、常见问题与实操建议。`,
      published_at: "2026-12-08",
    },
    {
      title: `社区讨论：${cleanQ} 常见注意事项`,
      url: `https://www.caimogu.cc/post/2535853.html`,
      domain: "www.caimogu.cc",
      snippet: `汇总一线用户关于「${cleanQ}」的实测反馈与边界条件说明。`,
      published_at: "2026-12-07",
    },
  ];
  return {
    ok: true,
    provider: "mock",
    query,
    latency_ms: Math.max(12, Date.now() - startMs),
    results: generic.slice(0, limit),
  };
}

// ============================================================================
// Live Search Providers (Bing RSS XML, OpenAI Responses web_search, Brave, Tavily, SearXNG)
// ============================================================================

function parseBingRssXml(xml: string, maxResults: number): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRegex.exec(xml)) !== null && items.length < maxResults) {
    const block = m[1];
    const tag = (name: string): string => {
      const r = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, "i");
      const found = r.exec(block);
      return found ? decodeHtmlEntities(found[1]).replace(/<[^>]+>/g, "").trim() : "";
    };
    const title = tag("title");
    const url = tag("link");
    const snippet = tag("description");
    const published_at = tag("pubDate") || undefined;
    if (!url || !/^https?:\/\//i.test(url)) continue;
    items.push({
      title: title || url,
      url,
      domain: extractDomain(url),
      snippet,
      ...(published_at ? { published_at } : {}),
    });
  }
  return items;
}

async function searchBingRss(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResultItem[]> {
  const endpoint = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`;
  const timeoutSig = AbortSignal.timeout(8000);
  const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
  const res = await fetch(endpoint, {
    headers: {
      "User-Agent": DEFAULT_USER_AGENT,
      Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    signal: combined,
  });
  if (!res.ok) {
    throw new Error(`Bing RSS HTTP ${res.status}`);
  }
  const xml = await res.text();
  return parseBingRssXml(xml, maxResults);
}

async function searchOpenAINative(
  query: string,
  maxResults: number,
  signal?: AbortSignal,
): Promise<{ results: WebSearchResultItem[]; summary_hint?: string }> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY not configured");
  }
  const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = process.env.OPENAI_WEB_SEARCH_MODEL || process.env.OPENAI_MODEL || "gpt-4o-mini";
  const timeoutSig = AbortSignal.timeout(25000);
  const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

  const payload = {
    model,
    tools: [{ type: "web_search" }],
    input: `Search the web for: "${query}". Return a concise factual summary with authoritative primary source citations (especially official announcements/docs). Limit to the top ${maxResults} most relevant sources.`,
  };

  const res = await fetch(`${baseUrl}/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: combined,
  });
  if (!res.ok) {
    throw new Error(`OpenAI web_search HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    output_text?: string;
    output?: Array<{
      type?: string;
      action?: { sources?: Array<{ url?: string; title?: string }> };
      content?: Array<{
        type?: string;
        text?: string;
        annotations?: Array<{
          type?: string;
          url?: string;
          title?: string;
          start_index?: number;
          end_index?: number;
        }>;
      }>;
    }>;
  };

  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  const textParts: string[] = [];

  for (const item of data.output ?? []) {
    if (item.type === "web_search_call" && Array.isArray(item.action?.sources)) {
      for (const s of item.action.sources) {
        if (!s.url || !/^https?:\/\//i.test(s.url)) continue;
        const key = normalizeUrlForDedup(s.url);
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          title: s.title || s.url,
          url: s.url,
          domain: extractDomain(s.url),
          snippet: "",
        });
      }
    }
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (typeof part.text === "string" && part.text.trim()) {
          textParts.push(part.text.trim());
        }
        for (const ann of part.annotations ?? []) {
          if (ann.type === "url_citation" && ann.url && /^https?:\/\//i.test(ann.url)) {
            const key = normalizeUrlForDedup(ann.url);
            const snippetCtx =
              typeof part.text === "string" && typeof ann.start_index === "number"
                ? part.text
                    .slice(Math.max(0, ann.start_index - 120), Math.min(part.text.length, (ann.end_index ?? ann.start_index) + 120))
                    .replace(/\s+/g, " ")
                    .trim()
                : "";
            if (!seen.has(key)) {
              seen.add(key);
              results.push({
                title: ann.title || ann.url,
                url: ann.url,
                domain: extractDomain(ann.url),
                snippet: snippetCtx,
              });
            } else if (snippetCtx) {
              const existing = results.find((r) => normalizeUrlForDedup(r.url) === key);
              if (existing && !existing.snippet) existing.snippet = snippetCtx;
            }
          }
        }
      }
    }
  }

  const summary = textParts.join("\n").trim() || data.output_text?.trim() || undefined;
  return { results: results.slice(0, maxResults), summary_hint: summary };
}

async function searchBrave(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResultItem[]> {
  const key = process.env.BRAVE_API_KEY?.trim();
  if (!key) throw new Error("BRAVE_API_KEY not configured");
  const timeoutSig = AbortSignal.timeout(10000);
  const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
  const res = await fetch(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`,
    {
      headers: { Accept: "application/json", "X-Subscription-Token": key },
      signal: combined,
    },
  );
  if (!res.ok) throw new Error(`Brave Search HTTP ${res.status}`);
  const data = (await res.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> };
  };
  return (data.web?.results ?? [])
    .filter((r) => r.url && /^https?:\/\//i.test(r.url))
    .slice(0, maxResults)
    .map((r) => ({
      title: r.title || r.url!,
      url: r.url!,
      domain: extractDomain(r.url!),
      snippet: r.description || "",
      ...(r.age ? { published_at: r.age } : {}),
    }));
}

async function searchTavily(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResultItem[]> {
  const key = process.env.TAVILY_API_KEY?.trim();
  if (!key) throw new Error("TAVILY_API_KEY not configured");
  const timeoutSig = AbortSignal.timeout(12000);
  const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: key, query, max_results: maxResults, search_depth: "basic" }),
    signal: combined,
  });
  if (!res.ok) throw new Error(`Tavily Search HTTP ${res.status}`);
  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
  };
  return (data.results ?? [])
    .filter((r) => r.url && /^https?:\/\//i.test(r.url))
    .slice(0, maxResults)
    .map((r) => ({
      title: r.title || r.url!,
      url: r.url!,
      domain: extractDomain(r.url!),
      snippet: r.content || "",
      ...(r.published_date ? { published_at: r.published_date } : {}),
    }));
}

async function searchSearxng(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResultItem[]> {
  const base = process.env.SEARXNG_URL?.trim().replace(/\/+$/, "");
  if (!base) throw new Error("SEARXNG_URL not configured");
  const timeoutSig = AbortSignal.timeout(10000);
  const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
  const res = await fetch(`${base}/search?format=json&q=${encodeURIComponent(query)}`, {
    headers: { Accept: "application/json", "User-Agent": DEFAULT_USER_AGENT },
    signal: combined,
  });
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
  const data = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string; publishedDate?: string }>;
  };
  return (data.results ?? [])
    .filter((r) => r.url && /^https?:\/\//i.test(r.url))
    .slice(0, maxResults)
    .map((r) => ({
      title: r.title || r.url!,
      url: r.url!,
      domain: extractDomain(r.url!),
      snippet: r.content || "",
      ...(r.publishedDate ? { published_at: r.publishedDate } : {}),
    }));
}

function mergeAndDeduplicateResults(lists: WebSearchResultItem[][], maxResults: number): WebSearchResultItem[] {
  const seen = new Set<string>();
  const out: WebSearchResultItem[] = [];
  for (const list of lists) {
    for (const item of list) {
      const key = normalizeUrlForDedup(item.url);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
      if (out.length >= maxResults) return out;
    }
  }
  return out;
}

function resolveProviderMode(defaultMode?: "auto" | "mock"): string {
  const explicit = (process.env.WEB_SEARCH_PROVIDER ?? "").trim().toLowerCase();
  if (explicit) return explicit;
  if (defaultMode === "mock") return "mock";
  const llmProv = (process.env.LLM_PROVIDER ?? "").trim().toLowerCase();
  if (llmProv === "mock") return "mock";
  if (!llmProv && !process.env.OPENAI_API_KEY && !process.env.BRAVE_API_KEY && !process.env.TAVILY_API_KEY && !process.env.SEARXNG_URL) {
    return "mock";
  }
  return "auto";
}

function shouldUseOpenAIResponsesSearch(): boolean {
  if (!process.env.OPENAI_API_KEY?.trim()) return false;
  const apiMode = (process.env.OPENAI_API_MODE ?? "auto").trim().toLowerCase();
  if (apiMode === "chat") return false;
  if (apiMode === "responses") return true;
  const model = (process.env.OPENAI_MODEL ?? "").trim();
  return /^(gpt-[56]|o[1-9]|gpt-4o)/i.test(model);
}

export async function webSearch(opts: WebSearchOptions): Promise<WebSearchResponse> {
  const startMs = Date.now();
  const query = String(opts.query ?? "").trim();
  const maxResults = Math.max(1, Math.min(10, Number(opts.max_results ?? 6) || 6));

  if (!query) {
    return {
      ok: false,
      provider: "mock",
      query: "",
      latency_ms: Date.now() - startMs,
      results: [],
      error: "Query must not be empty",
    };
  }

  const mode = resolveProviderMode(opts.defaultMode);

  if (mode === "mock") {
    return buildMockSearchResponse(query, maxResults, startMs);
  }

  try {
    if (mode === "brave") {
      const results = await searchBrave(query, maxResults, opts.signal);
      return { ok: true, provider: "brave", query, latency_ms: Date.now() - startMs, results };
    }
    if (mode === "tavily") {
      const results = await searchTavily(query, maxResults, opts.signal);
      return { ok: true, provider: "tavily", query, latency_ms: Date.now() - startMs, results };
    }
    if (mode === "searxng") {
      const results = await searchSearxng(query, maxResults, opts.signal);
      return { ok: true, provider: "searxng", query, latency_ms: Date.now() - startMs, results };
    }
    if (mode === "bing_rss" || mode === "bing") {
      const results = await searchBingRss(query, maxResults, opts.signal);
      return { ok: true, provider: "bing_rss", query, latency_ms: Date.now() - startMs, results };
    }
    if (mode === "openai_web_search" || mode === "openai") {
      const out = await searchOpenAINative(query, maxResults, opts.signal);
      return {
        ok: true,
        provider: "openai_web_search",
        query,
        latency_ms: Date.now() - startMs,
        results: out.results,
        summary_hint: out.summary_hint,
      };
    }

    // Auto / Hybrid mode
    if (process.env.BRAVE_API_KEY?.trim()) {
      const results = await searchBrave(query, maxResults, opts.signal);
      if (results.length > 0) {
        return { ok: true, provider: "brave", query, latency_ms: Date.now() - startMs, results };
      }
    }
    if (process.env.TAVILY_API_KEY?.trim()) {
      const results = await searchTavily(query, maxResults, opts.signal);
      if (results.length > 0) {
        return { ok: true, provider: "tavily", query, latency_ms: Date.now() - startMs, results };
      }
    }
    if (process.env.SEARXNG_URL?.trim()) {
      const results = await searchSearxng(query, maxResults, opts.signal);
      if (results.length > 0) {
        return { ok: true, provider: "searxng", query, latency_ms: Date.now() - startMs, results };
      }
    }

    const useOpenAI = shouldUseOpenAIResponsesSearch();
    if (useOpenAI) {
      const [openaiRes, bingRes] = await Promise.allSettled([
        searchOpenAINative(query, maxResults, opts.signal),
        searchBingRss(query, maxResults, opts.signal),
      ]);
      const openaiItems = openaiRes.status === "fulfilled" ? openaiRes.value.results : [];
      const bingItems = bingRes.status === "fulfilled" ? bingRes.value : [];
      const summaryHint = openaiRes.status === "fulfilled" ? openaiRes.value.summary_hint : undefined;
      // Rank OpenAI grounded citations first, then Bing RSS results
      const merged = mergeAndDeduplicateResults([openaiItems, bingItems], maxResults);
      if (merged.length > 0 || summaryHint) {
        const provider: WebSearchProviderName =
          openaiItems.length > 0 && bingItems.length > 0
            ? "hybrid"
            : openaiItems.length > 0 || summaryHint
              ? "openai_web_search"
              : "bing_rss";
        return {
          ok: true,
          provider,
          query,
          latency_ms: Date.now() - startMs,
          results: merged,
          ...(summaryHint ? { summary_hint: summaryHint } : {}),
        };
      }
      const errMsg = [
        openaiRes.status === "rejected" ? `openai: ${String(openaiRes.reason)}` : "",
        bingRes.status === "rejected" ? `bing: ${String(bingRes.reason)}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      return {
        ok: false,
        provider: "hybrid",
        query,
        latency_ms: Date.now() - startMs,
        results: [],
        error: errMsg || "No search results found",
      };
    }

    const bingItems = await searchBingRss(query, maxResults, opts.signal);
    return {
      ok: true,
      provider: "bing_rss",
      query,
      latency_ms: Date.now() - startMs,
      results: bingItems,
    };
  } catch (err) {
    return {
      ok: false,
      provider: "bing_rss",
      query,
      latency_ms: Date.now() - startMs,
      results: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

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

  // Peek first 4KB as latin1 to locate HTML <meta charset=...> or http-equiv Content-Type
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

  // Preserve readable Markdown-like structure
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
  const rawUrl = String(opts.url ?? "").trim();
  const maxChars = Math.max(500, Math.min(50_000, Number(opts.max_chars ?? 12_000) || 12_000));
  const fetchedAt = new Date().toISOString();
  const mode = resolveProviderMode(opts.defaultMode);

  // 1. SSRF validation ALWAYS runs FIRST — even in mock mode!
  const check = await validatePublicUrl(rawUrl, { allowOfflineMockFixture: mode === "mock" });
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
  if (mode === "mock") {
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

      const isHtml = /text\/html|application\/xhtml/i.test(contentType) || /<html[\s>]|<!doctype\s+html/i.test(decoded.slice(0, 512));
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
