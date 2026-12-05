// URL のページを取りにいき、OGP・<title>・JSON-LD（構造化データ）から要点を抜き出す。
// AI を使わなくても形になるよう、タイトルの整形とカテゴリの推測（ドメインから）もここでやる。

export class Fail extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const MAX_BYTES = 1_500_000;
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) " +
  "Version/18.0 Mobile/15E148 Safari/604.1";

/** 社内・端末内などのアドレスには取りにいかない（サーバーを踏み台にされないように） */
function blockedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h.includes(".") || h.includes(":")) return true; // ドットなしの名前と IPv6 の直書きは断る
  if (/(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(h)) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = +m[1], b = +m[2];
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export function checkUrl(raw: unknown): URL {
  let u: URL;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw new Fail(400, "bad_url", "URLが読み取れませんでした");
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || blockedHost(u.hostname)) {
    throw new Fail(400, "bad_url", "このURLからは取得できません");
  }
  return u;
}

/** リダイレクトを1回ずつ確かめながらたどり、HTML を文字列で返す */
async function fetchHtml(start: URL): Promise<{ html: string; url: URL }> {
  let url = start;
  for (let hop = 0; hop < 6; hop++) {
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: "manual",
        headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", "Accept-Language": "ja,en;q=0.7" },
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new Fail(422, "fetch_failed", "ページを開けませんでした");
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) break;
      url = checkUrl(new URL(loc, url).href);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Fail(422, "fetch_failed", "ページを開けませんでした（サイトに断られました）");
    }
    const type = res.headers.get("content-type") ?? "";
    if (type && !/html|xml/i.test(type)) {
      await res.body?.cancel();
      throw new Fail(422, "not_html", "ウェブページではないため情報を取得できません");
    }
    // 大きすぎるページは先頭だけ読む（必要な情報はたいてい前のほうにある）
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body!.getReader();
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    await reader.cancel().catch(() => {});
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { bytes.set(c.subarray(0, Math.min(c.length, size - at)), at); at += c.length; }
    return { html: decode(bytes, type), url };
  }
  throw new Fail(422, "fetch_failed", "ページを開けませんでした（転送が多すぎます）");
}

/** Shift_JIS・EUC-JP の古いサイトもあるので、文字コードを見てから読む */
function decode(bytes: Uint8Array, contentType: string): string {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const cs = (contentType.match(/charset=["']?([\w-]+)/i) ?? head.match(/<meta[^>]+charset=["']?([\w-]+)/i) ?? [])[1];
  try {
    return new TextDecoder(cs || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const unent = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
const tidy = (s: unknown, max = 300) => unent(String(s ?? "")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return out;
}

export type PageInfo = {
  url: string;
  domain: string;
  site: string;
  title: string; // 整形前（og:title か <title>）
  description: string;
  image: string;
  facts: string[]; // 構造化データの要点（住所・価格・公開日など）
  kind: string; // 構造化データの種類（Restaurant, Product, Movie など）
  // 以下はプラスの高精度抽出と通知に使う（取れたものだけ）
  name: string; // 構造化データの名前（店名・商品名・作品名）
  address: string;
  hours: string; // 営業時間
  price: number | null; // 現在価格（円）
  availability: string; // 在庫（「在庫あり」「在庫なし」など）
  release: string; // 公開日・発売日・開催日（YYYY-MM-DD）
  geo: { lat: number; lng: number } | null;
};

export async function readPage(start: URL): Promise<PageInfo> {
  const { html, url } = await fetchHtml(start);
  const meta: Record<string, string> = {};
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const key = (a.property || a.name || a.itemprop || "").toLowerCase();
    if (key && a.content && !(key in meta)) meta[key] = a.content;
  }
  const titleTag = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1] ?? "";

  // JSON-LD
  const nodes: Record<string, unknown>[] = [];
  const walk = (x: unknown) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      if (o["@graph"]) walk(o["@graph"]);
      if (o["@type"]) nodes.push(o);
    }
  };
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(m[1].trim())); } catch { /* 壊れた JSON-LD は無視 */ }
  }
  const typeOf = (o: Record<string, unknown>) => [o["@type"]].flat().map(String);
  const WANTED = /Restaurant|FoodEstablishment|CafeOrCoffeeShop|Bakery|BarOrPub|LocalBusiness|Store|Hotel|LodgingBusiness|TouristAttraction|Place|Museum|Park|Product|Movie|TVSeries|Book|Event|Recipe|VideoGame|MusicAlbum|Course/;
  const main = nodes.find((o) => typeOf(o).some((t) => WANTED.test(t)));

  const facts: string[] = [];
  let ldImage = "";
  const extra = { name: "", address: "", hours: "", price: null as number | null, availability: "", release: "", geo: null as { lat: number; lng: number } | null };
  if (main) {
    const s = (v: unknown): string => {
      if (v == null) return "";
      if (Array.isArray(v)) return v.map(s).filter(Boolean).slice(0, 3).join("、");
      if (typeof v === "object") {
        const o = v as Record<string, unknown>;
        if (o.name) return s(o.name);
        if (o.addressRegion || o.addressLocality || o.streetAddress) {
          return [o.addressRegion, o.addressLocality, o.streetAddress].map((x) => tidy(x, 80)).filter(Boolean).join("");
        }
        return "";
      }
      return tidy(v, 120);
    };
    const add = (label: string, v: unknown) => { const t = s(v); if (t) facts.push(`${label}：${t}`); };
    add("住所", main.address);
    add("ジャンル", main.servesCuisine);
    add("価格帯", main.priceRange);
    const offers = [main.offers].flat()[0] as Record<string, unknown> | undefined;
    if (offers && (offers.price ?? offers.lowPrice)) {
      const p = String(offers.price ?? offers.lowPrice);
      const cur = String(offers.priceCurrency ?? "");
      facts.push(`価格：${cur === "JPY" || !cur ? `${Number(p).toLocaleString("ja-JP")}円` : `${p} ${cur}`}`);
    }
    add("監督", main.director);
    add("著者", main.author);
    add("ブランド", main.brand);
    add("開催日", main.startDate);
    add("公開日", main.datePublished);
    add("電話", main.telephone);
    extra.name = tidy(typeof main.name === "string" ? main.name : "", 120);
    extra.address = s(main.address);
    extra.hours = hoursOf(main.openingHours ?? main.openingHoursSpecification);
    if (offers) {
      extra.price = yen(offers.price ?? offers.lowPrice, offers.priceCurrency);
      extra.availability = stockOf(offers.availability);
    }
    extra.release = isoDate(main.releaseDate ?? main.startDate ?? main.datePublished ?? main.dateCreated);
    const g = main.geo as Record<string, unknown> | undefined;
    const lat = Number(g?.latitude), lng = Number(g?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng)) {
      extra.geo = { lat, lng };
    }
    const img = [main.image].flat()[0] as unknown;
    ldImage = typeof img === "string" ? img : img && typeof img === "object" ? String((img as Record<string, unknown>).url ?? "") : "";
  }

  // 空のとき（new URL("", base) はページ自体になる）と「画像なし」の代わり画像は使わない
  const abs = (u: string) => {
    if (!u.trim()) return "";
    try {
      const x = new URL(unent(u.trim()), url);
      return /^https?:$/.test(x.protocol) && !/no_?photo|no_?img|no_?image|noimage|placeholder|dummy/i.test(x.pathname) ? x.href : "";
    } catch { return ""; }
  };
  return {
    url: url.href,
    domain: url.hostname.replace(/^www\./, ""),
    site: tidy(meta["og:site_name"] || meta["application-name"], 60),
    title: tidy(meta["og:title"] || meta["twitter:title"] || titleTag || (main ? (main as Record<string, unknown>).name : ""), 200),
    description: tidy(meta["og:description"] || meta["description"] || meta["twitter:description"], 400),
    image: abs(meta["og:image:secure_url"] || meta["og:image"] || meta["twitter:image"] || meta["twitter:image:src"] || ldImage || ""),
    facts: facts.slice(0, 6),
    kind: main ? typeOf(main)[0] : "",
    ...extra,
    // 構造化データに価格が無いサイトは OGP の商品価格を使う
    price: extra.price ?? yen(meta["product:price:amount"] ?? meta["og:price:amount"], meta["product:price:currency"] ?? meta["og:price:currency"]),
  };
}

/** 円の価格だけを数にする（他の通貨・0円・読めないものは null） */
function yen(v: unknown, currency: unknown): number | null {
  const cur = String(currency ?? "").toUpperCase();
  if (cur && cur !== "JPY") return null;
  const n = Math.round(Number(String(v ?? "").replace(/[,，円¥￥\s]/g, "")));
  return Number.isFinite(n) && n > 0 && n < 100_000_000 ? n : null;
}
function stockOf(v: unknown): string {
  const t = String(v ?? "");
  if (/InStock|LimitedAvailability|OnlineOnly/i.test(t)) return "在庫あり";
  if (/OutOfStock|SoldOut|Discontinued/i.test(t)) return "在庫なし";
  if (/PreOrder|PreSale/i.test(t)) return "予約受付中";
  return "";
}
/** 2026-12-18、2026-12-18T00:00:00+09:00、2026/12/18 などを YYYY-MM-DD に */
export function isoDate(v: unknown): string {
  const m = String(v ?? "").match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (!m) return "";
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  if (y < 1900 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return "";
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
/** openingHours（"Mo-Fr 11:00-20:00" や配列）・openingHoursSpecification を短い1行に */
function hoursOf(v: unknown): string {
  const list = [v ?? []].flat().slice(0, 7);
  const out: string[] = [];
  for (const x of list) {
    if (typeof x === "string") out.push(tidy(x, 60));
    else if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      const days = [o.dayOfWeek ?? []].flat().map((d) => String(d).replace(/^.*\//, "").slice(0, 3)).join(",");
      if (o.opens && o.closes) out.push(`${days ? days + " " : ""}${String(o.opens).slice(0, 5)}-${String(o.closes).slice(0, 5)}`);
    }
  }
  return out.filter(Boolean).join(" / ").slice(0, 120);
}

/* ---------------- AI を使わないときの整形 ---------------- */

const SITE_WORDS = /amazon|楽天|rakuten|食べログ|tabelog|yahoo|ヤフー|映画\.com|filmarks|cookpad|クックパッド|じゃらん|jalan|tripadvisor|トリップアドバイザー|ぐるなび|ホットペッパー|hotpepper|retty|youtube|instagram|note|zozotown|メルカリ|mercari|一休|ikyu|クラシル|delish|eiga|netflix|u-next|prime video/i;

/** 「店名 (エリア/ジャンル) - 食べログ」「Amazon.co.jp: 商品名 : 家電」などからサイト名を外す */
export function cleanTitle(raw: string, site: string, domain: string): string {
  let t = raw.replace(/^Amazon\.co\.jp\s*[:：]\s*/i, "").replace(/^【[^】]*(楽天|Yahoo|公式)[^】]*】\s*/, "");
  const parts = t.split(/\s+[|｜\-–—:：]\s+|｜|\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
  const host = domain.toLowerCase();
  const isSite = (p: string) => {
    const q = p.toLowerCase().replace(/\s+/g, "");
    return SITE_WORDS.test(p) || (!!site && (p.includes(site) || site.includes(p))) || (/^[a-z0-9.-]{3,}$/.test(q) && host.includes(q));
  };
  while (parts.length > 1 && isSite(parts[0])) parts.shift();
  // 「名前 - エリア | サイト名」「作品名 : 作品情報 - サイト名」のように、名前はいちばん前に来る
  t = (parts[0] ?? t).replace(/\s*[（(](?:[^()（）]*\/[^()（）]*)[)）]\s*$/, ""); // 食べログの「(エリア/ジャンル)」
  return t.slice(0, 80).trim();
}

/** ドメインからカテゴリの見当をつける（既定のカテゴリ名に当たるときだけ使う） */
const DOMAIN_CATS: [RegExp, string][] = [
  [/(^|\.)(tabelog\.com|retty\.me|hotpepper\.jp|gnavi\.co\.jp|gurunavi|ubereats\.com|demae-can\.com)$/, "食べたい"],
  [/(^|\.)(amazon\.(co\.jp|com)|rakuten\.co\.jp|shopping\.yahoo\.co\.jp|mercari\.com|zozo\.jp|yodobashi\.com|biccamera\.com|muji\.com|kakaku\.com|apple\.com)$/, "欲しい"],
  [/(^|\.)(eiga\.com|filmarks\.com|netflix\.com|imdb\.com|movies\.yahoo\.co\.jp|unext\.jp|video\.unext\.jp|disneyplus\.com|hulu\.jp|abema\.tv|primevideo\.com|youtube\.com|youtu\.be)$/, "観たい"],
  [/(^|\.)(jalan\.net|tripadvisor\.(jp|com)|rurubu\.jp|ikyu\.com|booking\.com|travel\.rakuten\.co\.jp|asoview\.com|walkerplus\.com|maps\.google\.com|goo\.gl|maps\.app\.goo\.gl)$/, "行きたい"],
  [/(^|\.)(cookpad\.com|delishkitchen\.tv|kurashiru\.com|recipe\.rakuten\.co\.jp|lettuceclub\.net)$/, "作りたい"],
];
const KIND_CATS: [RegExp, string][] = [
  [/Restaurant|FoodEstablishment|Cafe|Bakery|BarOrPub/, "食べたい"],
  [/Product/, "欲しい"],
  [/Movie|TVSeries/, "観たい"],
  [/Hotel|Lodging|TouristAttraction|Museum|Park|Place|Event/, "行きたい"],
  [/Recipe/, "作りたい"],
];
export function guessCategory(info: PageInfo, cats: string[]): string {
  // 構造化データの種類 → ドメイン の順。travel.rakuten・recipe.rakuten は rakuten.co.jp より先に当てる
  const d = info.domain;
  const hit = KIND_CATS.find(([re]) => re.test(info.kind))?.[1] ??
    (/(^|\.)travel\.rakuten\.co\.jp$/.test(d) ? "行きたい" : /(^|\.)recipe\.rakuten\.co\.jp$/.test(d) ? "作りたい"
      : DOMAIN_CATS.find(([re]) => re.test(d))?.[1]);
  return hit && cats.includes(hit) ? hit : "";
}

export function factsNote(info: PageInfo): string {
  return info.facts.slice(0, 3).join(" / ").slice(0, 160);
}
