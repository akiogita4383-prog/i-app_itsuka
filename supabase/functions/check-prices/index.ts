// 値下がりの確認（いつか帳プラス）。pg_cron から深夜に呼ばれ、前回の確認から20時間以上たった監視をまとめて確かめる。
// 前回の価格から 5% 以上、または 500円以上 下がっていたら、プッシュ通知で知らせる。
// 呼べるのは pg_cron だけ（Authorization: Bearer <CRON_SECRET>）。--no-verify-jwt で置く。
import { admin, json } from "../_shared/http.ts";
import { apnsReady, sendPush } from "../_shared/apns.ts";
import { readPage } from "../analyze-input/page.ts";

const SECRET = Deno.env.get("CRON_SECRET") ?? "";
const BATCH = 40; // 1回で確かめる件数（10分おきに何度か呼ばれる）
const PARALLEL = 5;
const MAX_FAILS = 14; // 2週間読めなかったら監視をやめる

type Watcher = {
  id: string; user_id: string; item_local_id: string; notebook_id: string; title: string; url: string;
  initial_price: number; last_price: number; device_token: string; fail_count: number;
};

/** 値下がりとみなすか（前回の価格から 5% 以上、または 500円以上） */
export const isDrop = (before: number, now: number) => now < before && (before - now >= 500 || (before - now) / before >= 0.05);

Deno.serve(async (req) => {
  if (!SECRET || req.headers.get("Authorization") !== `Bearer ${SECRET}`) return json({ error: "unauthorized" }, 401);
  if (!apnsReady()) return json({ error: "apns not configured" }, 503);
  const db = admin();
  const now = new Date();
  const since = new Date(now.getTime() - 20 * 3600_000).toISOString();
  const { data, error } = await db.from("price_watchers").select("*").eq("is_active", true)
    .or(`last_checked_at.is.null,last_checked_at.lt.${since}`)
    .order("last_checked_at", { ascending: true, nullsFirst: true }).limit(BATCH);
  if (error) { console.error(error); return json({ error: "select failed" }, 500); }
  const rows = (data ?? []) as Watcher[];
  if (!rows.length) return json({ checked: 0, sent: 0 });

  // プラスの人の分だけ確かめる（解約した人の監視は残しておき、戻ってきたら再開する）
  const { data: profs } = await db.from("profiles").select("id, plan, plan_expires_at").in("id", [...new Set(rows.map((r) => r.user_id))]);
  const plus = new Set((profs ?? []).filter((p) => p.plan === "plus" && (!p.plan_expires_at || new Date(p.plan_expires_at) > now)).map((p) => p.id));

  let checked = 0, sent = 0;
  const queue = rows.slice();
  const work = async () => {
    for (let w = queue.shift(); w; w = queue.shift()) {
      const patch: Record<string, unknown> = { last_checked_at: now.toISOString(), updated_at: now.toISOString() };
      if (plus.has(w.user_id)) {
        let price: number | null = null;
        try { price = (await readPage(new URL(w.url))).price; } catch (e) { console.warn("read", w.url, String(e)); }
        checked++;
        if (!price) {
          patch.fail_count = w.fail_count + 1;
          if (w.fail_count + 1 >= MAX_FAILS) patch.is_active = false;
        } else {
          patch.fail_count = 0;
          patch.last_price = price;
          if (isDrop(w.last_price, price)) {
            const yen = (n: number) => n.toLocaleString("ja-JP");
            const r = await sendPush(w.device_token, {
              title: "値下がりのお知らせ 🏷",
              body: `『${w.title}』が ${yen(w.initial_price)}円 → ${yen(price)}円 になりました`,
              data: { itsuka_open: w.item_local_id, itsuka_nb: w.notebook_id },
            });
            if (r.ok) sent++;
            if (r.gone) patch.is_active = false;
          }
        }
      }
      const { error: e2 } = await db.from("price_watchers").update(patch).eq("id", w.id);
      if (e2) console.error("update", e2);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  return json({ checked, sent });
});
