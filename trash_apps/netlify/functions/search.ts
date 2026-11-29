import type { Handler, HandlerEvent } from "@netlify/functions";

const SERPER_API_KEY = process.env.SERPER_API_KEY!;
const GITHUB_PAT     = process.env.GITHUB_PAT!;
const GITHUB_OWNER   = process.env.GITHUB_OWNER!;
const GITHUB_REPO    = process.env.GITHUB_REPO!;
const DATA_BRANCH    = "data";
const HISTORY_PATH   = "data/search_history.json";
const BLACKLIST_PATH = "data/blacklist.json";
const DOMAINS_PATH   = "data/domains.json";
const WHITELIST_PATH = "data/whitelist.json"; // タイトルフィルタ除外ホワイトリスト
const LAST_RESULT_PATH = "data/last_result.json";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

type DateRestrict = "d3" | "w1" | "w2" | "m1";

const TBS_MAP: Record<DateRestrict, string> = {
  d3: "qdr:d3",
  w1: "qdr:w",
  w2: "qdr:w2",
  m1: "qdr:m",
};

interface SearchResult {
  url: string; title: string; description: string; fetchedAt: string;
}
interface AnnotatedResult extends SearchResult {
  status: "new" | "duplicate" | "blacklisted";
}
interface HistoryEntry extends SearchResult { query: string; }

// ---- GitHub API ----

async function ghGet(path: string): Promise<{ content: string; sha: string } | null> {
  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path}?ref=${DATA_BRANCH}`,
    { headers: { Authorization: `Bearer ${GITHUB_PAT}`, Accept: "application/vnd.github+json" } }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET failed: ${res.status}`);
  return res.json();
}

async function ghPut(path: string, content: string, sha: string | undefined, message: string) {
  const body: Record<string, unknown> = {
    message, branch: DATA_BRANCH,
    content: Buffer.from(content).toString("base64"),
  };
  if (sha) body.sha = sha;
  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${GITHUB_PAT}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) throw new Error(`GitHub PUT failed: ${res.status}`);
}

async function readJson<T>(path: string): Promise<{ data: T; sha: string | undefined }> {
  const file = await ghGet(path);
  if (!file) return { data: [] as unknown as T, sha: undefined };
  const decoded = Buffer.from(file.content, "base64").toString("utf-8");
  return { data: JSON.parse(decoded), sha: file.sha };
}

function isBlacklisted(url: string, blacklist: string[]): boolean {
  return blacklist.some((prefix) => {
    const n = prefix.startsWith("http") ? prefix : `https://${prefix}`;
    return url.startsWith(n) || url.startsWith(`http://${prefix}`);
  });
}

// ---- Handler ----

/**
 * Google の goto?url=... 形式リンクを、実際の遷移先URLに解決する。
 * goto は中継ページ(meta refresh)を挟むことがあるため、最大 MAX_HOPS 段まで追跡する。
 * 失敗・タイムアウト時は元のリンクをそのまま返す。
 */
const GOTO_PREFIX = "https://www.google.com/goto";
const MAX_HOPS = 3;

function isGoogleHost(u: string): boolean {
  try {
    const h = new URL(u).hostname;
    return /(^|\.)(google|gstatic|googleapis)\./i.test(h);
  } catch {
    return true;
  }
}

function extractMetaRefresh(html: string, base: string): string | null {
  // <meta ... content="5;url=/goto?..." ... http-equiv="refresh"> (属性の順序は不定)
  const tags = html.match(/<meta[^>]+>/gi) ?? [];
  for (const tag of tags) {
    if (!/http-equiv=["']?refresh/i.test(tag)) continue;
    const c = tag.match(/content=["']([^"']*)["']/i);
    const u = c?.[1].match(/url=(.+)$/i);
    if (u) return new URL(u[1].replace(/&amp;/g, "&").trim(), base).toString();
  }
  return null;
}

async function resolveGoto(link: string, dumpBody = false): Promise<string> {
  if (!link || !link.startsWith(GOTO_PREFIX)) return link;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5500);
  const cookies = new Map<string, string>();
  let current = link;
  let lastHtml = "";
  let lastStatus = 0;
  let firstHtml = "";
  let firstUrl = "";
  try {
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const res = await fetch(current, {
        redirect: "manual",
        signal: ctrl.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          "Accept-Language": "ja,en;q=0.8",
          ...(cookies.size ? { Cookie: [...cookies].map(([k, v]) => k + "=" + v).join("; ") } : {}),
        },
      });
      lastStatus = res.status;
      const setCookies: string[] = (res.headers as any).getSetCookie?.() ?? [];
      for (const sc of setCookies) {
        const [kv] = sc.split(";");
        const i = kv.indexOf("=");
        if (i > 0) cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
      }

      const loc = res.headers.get("location");
      if (loc) {
        const abs = new URL(loc, current).toString();
        if (!isGoogleHost(abs)) return abs;
        current = abs;
        continue;
      }

      lastHtml = (await res.text()).slice(0, 30000);
      if (hop === 0) { firstHtml = lastHtml; firstUrl = current; }
      const next = extractMetaRefresh(lastHtml, current);
      if (next) {
        if (!isGoogleHost(next)) return next;
        current = next;
        continue;
      }
      // 中継ページに外部リンクが直接載っている場合
      const a = lastHtml.match(/<a[^>]+href=["'](https?:\/\/[^"']+)["']/gi) ?? [];
      for (const tag of a) {
        const h = tag.match(/href=["']([^"']+)["']/i)?.[1].replace(/&amp;/g, "&");
        if (h && !isGoogleHost(h)) return h;
      }
      break;
    }
    console.log("[goto-resolve] unresolved status=" + lastStatus + " hops-url=" + current.slice(0, 80));
    if (dumpBody && firstHtml) {
      // 調査用(1ページにつき1回): 1段目の中継ページ本文(<style>除く)と、2段目リクエストの条件別テスト
      const strip = (h: string) => h.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/\s+/g, " ");
      console.log("[goto-probe] cookies=" + [...cookies.keys()].join(",") + " hop0-body=" + strip(firstHtml).slice(0, 3500));
      const nxt = extractMetaRefresh(firstHtml, firstUrl);
      if (nxt) {
        const cookieHeader = [...cookies].map(([k, v]) => k + "=" + v).join("; ");
        const gsid = new URL(link).searchParams.get("gsessionid") ?? "";
        const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
        const variants: [string, string, Record<string, string>][] = [
          ["A:plain", nxt, { "User-Agent": ua }],
          ["B:referer", nxt, { "User-Agent": ua, Referer: firstUrl }],
          ["C:referer+cookie", nxt, { "User-Agent": ua, Referer: firstUrl, ...(cookieHeader ? { Cookie: cookieHeader } : {}) }],
          ["D:+gsessionid", nxt + "&gsessionid=" + gsid, { "User-Agent": ua, Referer: firstUrl, ...(cookieHeader ? { Cookie: cookieHeader } : {}) }],
          ["E:orig-url-again", firstUrl, { "User-Agent": ua, Referer: "https://www.google.com/" }],
        ];
        await Promise.all(variants.map(async ([name, url, headers]) => {
          try {
            const r = await fetch(url, { redirect: "manual", headers, signal: AbortSignal.timeout(2500) });
            const t = r.status === 200 ? strip((await r.text()).slice(0, 30000)).slice(0, 200) : "";
            console.log("[goto-probe] " + name + " status=" + r.status + " location=" + (r.headers.get("location") ?? "-") + (t ? " body200=" + t : ""));
          } catch (e) {
            console.log("[goto-probe] " + name + " error=" + (e as Error).message);
          }
        }));
      }
    }
  } catch (e) {
    console.log("[goto-resolve] error:", (e as Error).message);
  } finally {
    clearTimeout(timer);
  }
  return link;
}

export const handler: Handler = async (event: HandlerEvent) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: CORS, body: "" };

  const method = event.httpMethod;
  const action = event.queryStringParameters?.action;

  try {
    // GET系
    if (method === "GET") {
      if (action === "blacklist") {
        const { data } = await readJson<string[]>(BLACKLIST_PATH);
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ blacklist: data }) };
      }
      if (action === "domains") {
        const { data } = await readJson<string[]>(DOMAINS_PATH);
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ domains: data }) };
      }
      if (action === "whitelist") {
        const { data } = await readJson<string[]>(WHITELIST_PATH);
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ whitelist: data }) };
      }
      if (action === "last_result") {
        const { data } = await readJson<unknown>(LAST_RESULT_PATH);
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ lastResult: data }) };
      }
      if (action === "history") {
        const { data } = await readJson<HistoryEntry[]>(HISTORY_PATH);
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ history: (data as HistoryEntry[]).slice(-500).reverse() }) };
      }
    }

    // DELETE系
    if (method === "DELETE") {
      if (action === "history") {
        const { sha } = await readJson<HistoryEntry[]>(HISTORY_PATH);
        await ghPut(HISTORY_PATH, "[]", sha, "data: 履歴を全件削除");
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true }) };
      }
      if (action === "blacklist") {
        const prefix = event.queryStringParameters?.prefix;
        if (!prefix) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "prefix required" }) };
        const { data, sha } = await readJson<string[]>(BLACKLIST_PATH);
        await ghPut(BLACKLIST_PATH, JSON.stringify((data as string[]).filter((p) => p !== prefix)), sha, `data: BLから削除 - ${prefix}`);
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true }) };
      }
      if (action === "domains") {
        const domain = event.queryStringParameters?.domain;
        if (!domain) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "domain required" }) };
        const { data, sha } = await readJson<string[]>(DOMAINS_PATH);
        await ghPut(DOMAINS_PATH, JSON.stringify((data as string[]).filter((d) => d !== domain)), sha, `data: 対象ドメインから削除 - ${domain}`);
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true }) };
      }
      if (action === "whitelist") {
        const domain = event.queryStringParameters?.domain;
        if (!domain) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "domain required" }) };
        const { data, sha } = await readJson<string[]>(WHITELIST_PATH);
        await ghPut(WHITELIST_PATH, JSON.stringify((data as string[]).filter((d) => d !== domain)), sha, `data: WLから削除 - ${domain}`);
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true }) };
      }
    }

    // PUT系
    if (method === "PUT") {
      const body = JSON.parse(event.body ?? "{}");

      if (action === "domains") {
        const { data, sha } = await readJson<string[]>(DOMAINS_PATH);
        const list = data as string[];
        if (body.domains && Array.isArray(body.domains)) {
          const incoming: string[] = body.domains.map((d: string) => d.trim()).filter(Boolean);
          const merged = Array.from(new Set([...list, ...incoming]));
          await ghPut(DOMAINS_PATH, JSON.stringify(merged), sha, `data: 対象ドメインに一括追加 - ${incoming.length}件`);
        } else {
          const domain: string = body.domain?.trim();
          if (!domain) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "domain required" }) };
          if (!list.includes(domain)) {
            list.push(domain);
            await ghPut(DOMAINS_PATH, JSON.stringify(list), sha, `data: 対象ドメインに追加 - ${domain}`);
          }
        }
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true }) };
      }

      if (action === "whitelist") {
        const { data, sha } = await readJson<string[]>(WHITELIST_PATH);
        const list = data as string[];
        if (body.domains && Array.isArray(body.domains)) {
          const incoming: string[] = body.domains.map((d: string) => d.trim()).filter(Boolean);
          const merged = Array.from(new Set([...list, ...incoming]));
          await ghPut(WHITELIST_PATH, JSON.stringify(merged), sha, `data: WLに一括追加 - ${incoming.length}件`);
        } else {
          const domain: string = body.domain?.trim();
          if (!domain) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "domain required" }) };
          if (!list.includes(domain)) {
            list.push(domain);
            await ghPut(WHITELIST_PATH, JSON.stringify(list), sha, `data: WLに追加 - ${domain}`);
          }
        }
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true }) };
      }

      // ブラックリスト（デフォルト）
      const { data, sha } = await readJson<string[]>(BLACKLIST_PATH);
      const list = data as string[];
      if (body.prefixes && Array.isArray(body.prefixes)) {
        const incoming: string[] = body.prefixes.map((p: string) => p.trim()).filter(Boolean);
        const merged = Array.from(new Set([...list, ...incoming]));
        await ghPut(BLACKLIST_PATH, JSON.stringify(merged), sha, `data: BLに一括追加 - ${incoming.length}件`);
      } else {
        const prefix: string = body.prefix?.trim();
        if (!prefix) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "prefix required" }) };
        if (!list.includes(prefix)) {
          list.push(prefix);
          await ghPut(BLACKLIST_PATH, JSON.stringify(list), sha, `data: BLに追加 - ${prefix}`);
        }
      }
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true }) };
    }

    if (method === "PATCH" && action === "last_result") {
      const body = JSON.parse(event.body ?? "{}");
      const { sha } = await readJson<unknown>(LAST_RESULT_PATH);
      await ghPut(
        LAST_RESULT_PATH,
        JSON.stringify(body.payload),
        sha,
        `data: 登録済みフラグを更新`
      );
      return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true }) };
    }

    // POST: 1ページ分の検索
    if (method === "POST") {
      const body = JSON.parse(event.body ?? "{}");
      const query: string = body.query?.trim();
      const dateRestrict: DateRestrict = body.dateRestrict ?? "w1";
      const page: number = Number(body.page) || 1;
      const deduplication: boolean = body.deduplication !== false;
      const isLast: boolean = body.isLast === true;

      if (!query) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "query required" }) };

      // isLast=true のときはSerperを叩かず履歴保存のみ
      if (isLast) {
        const finalResults: (SearchResult & { status?: string })[] = body.finalResults ?? [];
        const { data: historyRaw, sha: historySha } = await readJson<HistoryEntry[]>(HISTORY_PATH);
        const { data: blacklistRaw } = await readJson<string[]>(BLACKLIST_PATH);
        const history = historyRaw as HistoryEntry[];
        const blacklist = blacklistRaw as string[];
        const historyUrls = new Set(history.map((h) => h.url));
        const newItems = finalResults.filter((r) =>
          !isBlacklisted(r.url, blacklist) && (!deduplication || !historyUrls.has(r.url))
        );
        if (newItems.length > 0) {
          await ghPut(
            HISTORY_PATH,
            JSON.stringify([...history, ...newItems.map((r) => ({ ...r, query }))]),
            historySha,
            `data: 検索履歴を追加 - "${query}" (${newItems.length}件)`
          );
        }
        // 直前結果を保存（finalResultsをそのまま格納）
        const { sha: lastResultSha } = await readJson<unknown>(LAST_RESULT_PATH);
        const lastResultPayload = {
          query,
          executedAt: new Date().toISOString(),
          results: finalResults,
        };
        await ghPut(
          LAST_RESULT_PATH,
          JSON.stringify(lastResultPayload),
          lastResultSha,
          `data: 直前検索結果を保存 - "${query}"`
        );

        return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, saved: newItems.length }) };
      }

      // 通常検索: searchQuery があればそれを使い、なければ query をそのまま使う
      const searchQuery: string = body.searchQuery?.trim() || query;

      const serperRes = await fetch("https://google.serper.dev/search", {
        method: "POST",
        headers: { "X-API-KEY": SERPER_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ q: searchQuery, tbs: TBS_MAP[dateRestrict], num: 10, page, gl: "jp", hl: "ja" }),
      });
      if (!serperRes.ok) throw new Error(`Serper API error: ${serperRes.status}`);
      const serperData = await serperRes.json();
      const rawItems: { link: string; title: string; snippet: string }[] = serperData.organic ?? [];


      const firstGotoIdx = rawItems.findIndex((it) => it.link?.startsWith("https://www.google.com/goto"));
      const resolvedLinks = await Promise.all(rawItems.map((item, i) => resolveGoto(item.link, i === firstGotoIdx)));
      rawItems.forEach((it, i) => {
        if (it.link !== resolvedLinks[i] && it.link?.startsWith("https://www.google.com/goto")) {
          console.log("[goto-resolve] sample: " + it.link.slice(0, 60) + "... => " + resolvedLinks[i]);
        }
      });
      const rawResults: SearchResult[] = rawItems.map((item, i) => ({
        url: resolvedLinks[i],
        title: item.title,
        description: item.snippet?.replace(/\n/g, " ") ?? "",
        fetchedAt: new Date().toISOString(),
      }));
      const resolvedCount = rawItems.filter((it, i) => it.link !== resolvedLinks[i]).length;
      if (rawItems.some((it) => it.link?.startsWith("https://www.google.com/goto"))) {
        console.log("[goto-resolve] resolved " + resolvedCount + "/" +
          rawItems.filter((it) => it.link?.startsWith("https://www.google.com/goto")).length +
          " e.g. " + resolvedLinks.find((l) => !l.startsWith("https://www.google.com/goto")));
      }

      const [{ data: historyRaw }, { data: blacklistRaw }] = await Promise.all([
        readJson<HistoryEntry[]>(HISTORY_PATH),
        readJson<string[]>(BLACKLIST_PATH),
      ]);

      const history = historyRaw as HistoryEntry[];
      const blacklist = blacklistRaw as string[];
      const historyUrls = new Set(history.map((h) => h.url));

      const annotated: AnnotatedResult[] = rawResults.map((r) => ({
        ...r,
        status: isBlacklisted(r.url, blacklist) ? "blacklisted"
               : deduplication && historyUrls.has(r.url) ? "duplicate"
               : "new",
      }));

      return {
        statusCode: 200, headers: CORS,
        body: JSON.stringify({ results: annotated, hasMore: rawItems.length > 0 }),
      };
    }

    return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: "Method not allowed" }) };
  } catch (e) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }) };
  }
};