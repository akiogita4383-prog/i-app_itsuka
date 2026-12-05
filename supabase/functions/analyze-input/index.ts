// AI自動入力：画像の認識、または URL のサイト情報の取得をして、メモの本文・カテゴリ・補足を返す。
//   POST { kind: "image", image: <JPEG の Base64>, categories: string[] }
//   POST { kind: "url",   url: string,              categories: string[] }
//   200  { title, suggested_category, note, thumbnail_url?, quota, smart, plus_more }
//        smart = { place_query, maps_url, geo, tracking }（smart.ts）。plus_more は「プラスならもっと取れた」
//        プラス：note は1行要約＋最寄り駅・営業時間・予算・価格・公開日・地図リンクの箇条書き
//        無料　：note は1行要約だけ。tracking（値下がり・公開日の通知に使える情報）は判定だけ返す（プレビュー用）
//   429  { error: "quota", quota }            ← 今月の枠を使い切った
//   4xx/5xx { error, message, quota }         ← 失敗。回数は減らない
//
// 回数：解析の前に1回分を確保し（ai_take）、失敗したら返す（ai_refund）。成功したときだけ1回減ったままになる。
// 呼べるのはログイン中の人（匿名ログインをふくむ）だけ。数えるのは呼んだ本人の枠（個人用の帳・共有帳を問わない）。
import { admin, callerId, cors, json } from "../_shared/http.ts";
import { aiReady, type Detail, type FillPlus, fromImage, fromPage } from "./ai.ts";
import { checkUrl, cleanTitle, Fail, factsNote, guessCategory, readPage } from "./page.ts";
import { composeNote, decideTracking, oneLine, placeOf, type Smart } from "./smart.ts";

type Result = { title: string; category: string; note: string; thumbnail_url?: string; smart: Smart };

const MAX_IMAGE_B64 = 3_000_000; // 長辺1024pxの JPEG なら十分に収まる

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const uid = await callerId(req);
  if (!uid) return json({ error: "unauthorized", message: "ログインが切れました" }, 401);

  const body = await req.json().catch(() => ({}));
  const cats: string[] = (Array.isArray(body.categories) ? body.categories : [])
    .map((c: unknown) => String(c ?? "").trim().slice(0, 20)).filter(Boolean).slice(0, 30);

  // 中身を確かめてから枠を使う（明らかに無効な依頼で回数を減らさない）
  let job: (plus: boolean) => Promise<Result>;
  try {
    if (body.kind === "image") {
      const b64 = String(body.image ?? "").replace(/^data:[^,]*,/, "");
      if (!b64 || b64.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/=\s]+$/.test(b64.slice(0, 2000))) {
        throw new Fail(400, "bad_image", "画像を読み取れませんでした");
      }
      if (!aiReady()) throw new Fail(503, "not_ready", "自動入力は準備中です");
      job = (plus) => fromImageSmart(b64, cats, plus);
    } else if (body.kind === "url") {
      const url = checkUrl(body.url);
      job = (plus) => fromUrl(url, cats, plus);
    } else {
      throw new Fail(400, "bad_request", "依頼の形が正しくありません");
    }
  } catch (e) {
    return fail(e, null);
  }

  const db = admin();
  const take = await db.rpc("ai_take", { u: uid });
  if (take.error) {
    console.error("ai_take", take.error);
    return json({ error: "server", message: "うまくいきませんでした。もう一度お試しください" }, 500);
  }
  const { ok, ...quota } = take.data as { ok: boolean; reset_at: string; plus?: boolean };
  if (!ok) return json({ error: "quota", message: "今月の自動入力を使い切りました", quota }, 429);

  try {
    const plus = !!quota.plus;
    const r = await job(plus);
    if (!r.title) throw new Fail(422, "nothing", "読み取れる内容が見つかりませんでした");
    // 無料のときは場所の情報（地図・座標）は返さない。通知に使える情報の判定だけはプレビューのために返す
    const smart: Smart = plus ? r.smart : { place_query: "", maps_url: "", geo: null, tracking: r.smart.tracking };
    return json({
      title: r.title,
      suggested_category: r.category,
      note: r.note,
      thumbnail_url: r.thumbnail_url || null,
      smart,
      plus_more: !plus,
      quota,
    });
  } catch (e) {
    const back = await db.rpc("ai_refund", { u: uid, period: quota.reset_at });
    if (back.error) console.error("ai_refund", back.error);
    return fail(e, back.data ?? null);
  }
});

function fail(e: unknown, quota: unknown) {
  if (e instanceof Fail) return json({ error: e.code, message: e.message, quota }, e.status);
  console.error(e);
  return json({ error: "server", message: "うまくいきませんでした。もう一度お試しください", quota }, 500);
}

async function fromUrl(url: URL, cats: string[], plus: boolean): Promise<Result> {
  const info = await readPage(url);
  const fallbackCat = guessCategory(info, cats);
  let fill: FillPlus = {
    title: cleanTitle(info.title, info.site, info.domain),
    category: fallbackCat,
    note: factsNote(info),
  };
  if (aiReady() && (info.title || info.description)) {
    try {
      const ai = await fromPage({ ...info, hint: fallbackCat }, cats, plus);
      fill = {
        title: ai.title || fill.title,
        category: ai.category || fill.category,
        note: ai.note || fill.note,
        detail: ai.detail,
      };
    } catch (e) {
      // AI が使えなくても、ページから取れた情報だけで返す
      console.warn("page ai failed, using fallback", e);
    }
  }
  // ページの構造化データ（確かな値）を先に、AI の読み取りをその次に使う
  const d: Partial<Detail> = fill.detail ?? {};
  const detail: Partial<Detail> = {
    ...d,
    hours: info.hours || d.hours || "",
    price_yen: info.price ?? d.price_yen ?? 0,
    release_date: info.release || d.release_date || "",
  };
  const place = placeOf({ url: info.url, domain: info.domain, place: d.place, name: info.name, area: d.area, category: fill.category, kind: info.kind });
  const smart: Smart = {
    ...place,
    geo: info.geo,
    tracking: decideTracking({
      url: info.url, domain: info.domain, kind: info.kind, category: fill.category,
      price: detail.price_yen || null, availability: info.availability, release: detail.release_date,
    }),
  };
  const note = plus ? composeNote(fill.detail ? fill.note : oneLine(fill.note), detail, smart, fill.category) : oneLine(fill.note);
  return { title: fill.title, category: fill.category, note, thumbnail_url: info.image || undefined, smart };
}

async function fromImageSmart(b64: string, cats: string[], plus: boolean): Promise<Result> {
  const fill = await fromImage(b64, cats, plus);
  const d: Partial<Detail> = fill.detail ?? {};
  const place = placeOf({ place: d.place, category: fill.category });
  // 画像だけでは同じページを確かめに行けないので、価格の追跡はしない（公開日だけ）
  const smart: Smart = { ...place, geo: null, tracking: decideTracking({ category: fill.category, release: d.release_date }) };
  const note = plus ? composeNote(fill.note, d, smart, fill.category) : oneLine(fill.note);
  return { title: fill.title, category: fill.category, note, smart };
}
