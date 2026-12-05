// プラスの高精度抽出の結果を、メモ欄に入れる箇条書きと、通知に使う情報（場所・価格・公開日）にまとめる。
import type { Detail } from "./ai.ts";

export type Smart = {
  place_query: string; // 地図で探す名前（端末で緯度経度に直す）
  maps_url: string; // Google マップの検索リンク
  geo: { lat: number; lng: number } | null; // ページに座標があったときだけ
  tracking: { type: "price"; price: number; availability: string } | { type: "release"; date: string } | null;
};

/** 今日（日本時間）の YYYY-MM-DD */
export function todayJst(now = Date.now()): string {
  return new Date(now + 9 * 3600_000).toISOString().slice(0, 10);
}

export const mapsUrl = (q: string) => q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : "";

const SHOP = /(^|\.)(amazon\.(co\.jp|com)|amzn\.(to|asia)|rakuten\.co\.jp|shopping\.yahoo\.co\.jp|paypaymall\.yahoo\.co\.jp|yodobashi\.com|biccamera\.com|zozo\.jp|muji\.com|uniqlo\.com|apple\.com)$/;
const MAPS = /(^|\.)(maps\.google\.[a-z.]+|google\.[a-z.]+\/maps|maps\.app\.goo\.gl|goo\.gl)$/;

/**
 * 通知に使う情報を決める。
 * - 価格：URL があり（あとで同じページを確かめに行ける）、商品のページで、価格が取れたとき
 * - 公開日：今日以降の日付が取れたとき
 */
export function decideTracking(o: {
  url?: string; domain?: string; kind?: string; category?: string;
  price?: number | null; availability?: string; release?: string;
}, today = todayJst()): Smart["tracking"] {
  const productish = /Product/.test(o.kind ?? "") || SHOP.test(o.domain ?? "") || o.category === "欲しい";
  if (o.url && o.price && productish) return { type: "price", price: o.price, availability: o.availability ?? "" };
  if (o.release && o.release >= today) return { type: "release", date: o.release };
  return null;
}

/** 場所の検索名と地図のリンク。Google マップの URL を貼ったときはそれをそのまま使う */
export function placeOf(o: { url?: string; domain?: string; place?: string; name?: string; area?: string; category?: string; kind?: string }) {
  if (o.url && o.domain && (MAPS.test(o.domain) || /\/maps\//.test(o.url))) {
    return { place_query: o.place || o.name || "", maps_url: o.url };
  }
  const placeish = /Restaurant|Food|Cafe|Bakery|Bar|LocalBusiness|Store|Hotel|Lodging|Tourist|Museum|Park|Place/.test(o.kind ?? "") ||
    o.category === "行きたい" || o.category === "食べたい";
  const q = (o.place || (placeish && o.name ? [o.name, o.area].filter(Boolean).join(" ") : "")).trim();
  return { place_query: q, maps_url: mapsUrl(q) };
}

const slash = (d: string) => d.replace(/^(\d{4})-(\d{2})-(\d{2})$/, (_m, y, m, dd) => `${y}/${+m}/${+dd}`);

/** メモ欄に入れる箇条書き（1行目は要約） */
export function composeNote(summary: string, d: Partial<Detail>, s: Smart, category = ""): string {
  const t = s.tracking;
  const price = t?.type === "price" ? t.price : d.price_yen || 0;
  const release = t?.type === "release" ? t.date : d.release_date || "";
  const dayLabel = category === "欲しい" ? "発売日" : category === "行きたい" ? "開催日" : "公開日";
  return [
    summary,
    d.area && `・最寄り：${d.area}`,
    d.hours && `・営業時間：${d.hours}`,
    d.budget && `・予算：${d.budget}`,
    price && `・価格：${price.toLocaleString("ja-JP")}円${t?.type === "price" && t.availability ? `（${t.availability}）` : ""}`,
    release && `・${dayLabel}：${slash(release)}`,
    s.maps_url && `・地図：${s.maps_url}`,
  ].filter(Boolean).join("\n").slice(0, 600);
}

/** 無料のときのメモ（1行要約だけ） */
export const oneLine = (note: string) => (note.split("\n").map((x) => x.trim()).find(Boolean) ?? "").slice(0, 60);
