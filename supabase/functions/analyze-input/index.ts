// AI自動入力：画像の認識、または URL のサイト情報の取得をして、メモの本文・カテゴリ・補足を返す。
//   POST { kind: "image", image: <JPEG の Base64>, categories: string[] }
//   POST { kind: "url",   url: string,              categories: string[] }
//   200  { title, suggested_category, note, thumbnail_url?, quota }
//   429  { error: "quota", quota }            ← 今月の枠を使い切った
//   4xx/5xx { error, message, quota }         ← 失敗。回数は減らない
//
// 回数：解析の前に1回分を確保し（ai_take）、失敗したら返す（ai_refund）。成功したときだけ1回減ったままになる。
// 呼べるのはログイン中の人（匿名ログインをふくむ）だけ。数えるのは呼んだ本人の枠（個人用の帳・共有帳を問わない）。
import { admin, callerId, cors, json } from "../_shared/http.ts";
import { aiReady, type Fill, fromImage, fromPage } from "./ai.ts";
import { checkUrl, cleanTitle, Fail, factsNote, guessCategory, readPage } from "./page.ts";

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
  let job: () => Promise<Fill & { thumbnail_url?: string }>;
  try {
    if (body.kind === "image") {
      const b64 = String(body.image ?? "").replace(/^data:[^,]*,/, "");
      if (!b64 || b64.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/=\s]+$/.test(b64.slice(0, 2000))) {
        throw new Fail(400, "bad_image", "画像を読み取れませんでした");
      }
      if (!aiReady()) throw new Fail(503, "not_ready", "自動入力は準備中です");
      job = () => fromImage(b64, cats);
    } else if (body.kind === "url") {
      const url = checkUrl(body.url);
      job = () => fromUrl(url, cats);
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
  const { ok, ...quota } = take.data as { ok: boolean; reset_at: string };
  if (!ok) return json({ error: "quota", message: "今月の自動入力を使い切りました", quota }, 429);

  try {
    const r = await job();
    if (!r.title) throw new Fail(422, "nothing", "読み取れる内容が見つかりませんでした");
    return json({
      title: r.title,
      suggested_category: r.category,
      note: r.note,
      thumbnail_url: r.thumbnail_url || null,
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

async function fromUrl(url: URL, cats: string[]): Promise<Fill & { thumbnail_url?: string }> {
  const info = await readPage(url);
  const fallback: Fill = {
    title: cleanTitle(info.title, info.site, info.domain),
    category: guessCategory(info, cats),
    note: factsNote(info),
  };
  let fill = fallback;
  if (aiReady() && (info.title || info.description)) {
    try {
      const ai = await fromPage({ ...info, hint: fallback.category }, cats);
      fill = {
        title: ai.title || fallback.title,
        category: ai.category || fallback.category,
        note: ai.note || fallback.note,
      };
    } catch (e) {
      // AI が使えなくても、ページから取れた情報だけで返す
      console.warn("page ai failed, using fallback", e);
    }
  }
  return { ...fill, thumbnail_url: info.image || undefined };
}
