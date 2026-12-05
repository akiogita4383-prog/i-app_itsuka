// 軽量マルチモーダル LLM（既定は OpenAI の小さいモデル）で、画像や取得したページ情報から
// { title, category, note } を作る。API キーはサーバーのシークレットにだけ置く（アプリには入れない）。
import { Fail } from "./page.ts";

const API_KEY = Deno.env.get("OPENAI_API_KEY");
const MODEL = Deno.env.get("OPENAI_MODEL") ?? "gpt-4.1-mini";

export type Fill = { title: string; category: string; note: string };
/** プラスの高精度抽出で増える項目（わからないものは空文字・0） */
export type Detail = {
  area: string; // 最寄り駅・エリア（例「新宿駅 西口徒歩5分」）
  hours: string; // 営業時間・定休日
  budget: string; // 予算・価格帯
  place: string; // 地図で探すときの名前とエリア（場所でなければ空）
  release_date: string; // 公開日・発売日・開催日（YYYY-MM-DD）
  price_yen: number; // 価格（円）
};
export type FillPlus = Fill & { detail?: Detail };
export const aiReady = () => !!API_KEY;

const SYSTEM = `あなたはメモアプリ「いつか帳」の入力補助です。ユーザーは「いつか行きたい・食べたい・観たい・欲しい」ものを数秒でメモします。
与えられた内容から、ユーザーがメモしたい対象を1つだけ選び、次を日本語で返してください。
- title：メモの本文。対象が一目でわかる短い名前（40字以内）。例「〇〇カフェの季節のパフェ」「映画『△△』」「□□（著：××）」。
  サイト名・宣伝文句・記号の飾り・「公式」などは入れない。対象が読み取れないときは空文字。
- category：候補の中から最も合うもの。どれも合わなければ空文字。
- note：補足（店舗のエリア、価格帯、発売日・公開日、著者・監督など）。わかるものだけを1〜2行・80字以内で。なければ空文字。
推測で事実（住所・価格・日付）を作らないこと。画像や本文に書かれていることだけを使う。`;

// プラス：SNS のスクリーンショットや URL から、店舗の詳細まで整える
const DETAIL = `
加えて次も返してください（わからない項目は空文字、数は0）。
- note はこの場合「1行の要約」（40字以内）にする。駅・営業時間・価格は下の項目に分けて入れ、note に重ねない。
- area：最寄り駅とエリア。例「新宿駅 西口徒歩5分」「代官山」。
- hours：営業時間と定休日。例「11:00〜20:00（水曜定休）」。
- budget：予算・価格帯。例「ランチ1,000〜2,000円」。
- place：地図で探すための「店名や施設名 + エリア」。例「〇〇カフェ 新宿」。行く場所でなければ空文字。
- release_date：映画・作品の公開日・配信日、商品の発売日、イベントの開催日（YYYY-MM-DD）。年がわからなければ空文字。
- price_yen：商品の価格（円・整数）。なければ0。`;

async function ask(user: unknown[], cats: string[], plus = false): Promise<FillPlus> {
  if (!API_KEY) throw new Fail(503, "not_ready", "自動入力は準備中です");
  const base = {
    title: { type: "string" },
    category: { type: "string", enum: [...cats, ""] },
    note: { type: "string" },
  };
  const more = {
    area: { type: "string" },
    hours: { type: "string" },
    budget: { type: "string" },
    place: { type: "string" },
    release_date: { type: "string" },
    price_yen: { type: "integer" },
  };
  const props = plus ? { ...base, ...more } : base;
  const schema = { type: "object", additionalProperties: false, required: Object.keys(props), properties: props };
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          max_completion_tokens: plus ? 600 : 400,
          messages: [{ role: "system", content: plus ? SYSTEM + DETAIL : SYSTEM }, { role: "user", content: user }],
          response_format: { type: "json_schema", json_schema: { name: "itsuka_fill", strict: true, schema } },
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        const r = await res.json();
        const msg = r.choices?.[0]?.message;
        if (!msg || msg.refusal || !msg.content) throw new Fail(422, "nothing", "読み取れませんでした");
        const out = JSON.parse(msg.content) as Fill & Partial<Detail>;
        const str = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
        return {
          title: str(out.title, 80),
          category: cats.includes(out.category) ? out.category : "",
          note: str(out.note, 200),
          detail: plus
            ? {
              area: str(out.area, 60),
              hours: str(out.hours, 80),
              budget: str(out.budget, 60),
              place: str(out.place, 80),
              release_date: /^\d{4}-\d{2}-\d{2}$/.test(str(out.release_date, 10)) ? str(out.release_date, 10) : "",
              price_yen: Number.isInteger(out.price_yen) && (out.price_yen as number) > 0 ? out.price_yen as number : 0,
            }
            : undefined,
        };
      }
      console.error("[openai]", res.status, (await res.text()).slice(0, 400));
      if (!(res.status === 429 || res.status >= 500) || attempt >= 1) break;
    } catch (e) {
      if (e instanceof Fail) throw e;
      console.error("[openai] network", e);
      if (attempt >= 1) break;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Fail(502, "ai_failed", "読み取りに失敗しました。少し待ってからもう一度お試しください");
}

const catLine = (cats: string[]) => `カテゴリの候補：${cats.length ? cats.map((c) => `「${c}」`).join("") : "（なし）"}`;

export function fromImage(b64: string, cats: string[], plus = false): Promise<FillPlus> {
  return ask([
    { type: "text", text: `この画像（スクリーンショットや写真）をメモにします。\n${catLine(cats)}` },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}`, detail: "high" } },
  ], cats, plus);
}

export function fromPage(p: {
  url: string; domain: string; site: string; title: string; description: string; facts: string[]; kind: string; hint: string;
}, cats: string[], plus = false): Promise<FillPlus> {
  const lines = [
    `このウェブページをメモにします。`,
    catLine(cats),
    `URL：${p.url}`,
    p.site && `サイト名：${p.site}`,
    p.title && `ページのタイトル：${p.title}`,
    p.description && `説明：${p.description}`,
    p.kind && `構造化データの種類：${p.kind}`,
    p.facts.length ? `構造化データ：\n${p.facts.join("\n")}` : "",
    p.hint && `（参考：このサイトはふつう「${p.hint}」に入ります）`,
  ].filter(Boolean).join("\n");
  return ask([{ type: "text", text: lines }], cats, plus);
}
