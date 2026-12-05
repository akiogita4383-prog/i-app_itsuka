// App Store のレシート（StoreKit 2 の署名付きトランザクション）を検証して、profiles.plan を書く。
// 端末の自己申告は信じない。Apple の署名を検証できたものだけを反映する。
// 検証は jws.js（WebCrypto だけで書いたもの）。Apple の公式ライブラリは Supabase の実行環境では動かない。
import { verifyAppleJws } from "./jws.js";
import { admin } from "./http.ts";
export { admin, callerId, cors, json } from "./http.ts";

export const BUNDLE_ID = Deno.env.get("APPLE_BUNDLE_ID") ?? "com.akioyamamoto.itsuka";
const APP_APPLE_ID = Number(Deno.env.get("APPLE_APP_ID") ?? "6831889070");
export const PRODUCT_IDS = (Deno.env.get("PLUS_PRODUCT_IDS") ?? "itsuka.plus.monthly,itsuka.plus.yearly")
  .split(",").map((s) => s.trim());

/** 使う項目だけ（StoreKit 2 の JWSTransactionDecodedPayload） */
export type Transaction = {
  productId?: string;
  bundleId?: string;
  expiresDate?: number;
  revocationDate?: number;
  appAccountToken?: string;
  environment?: string;
};

const ROOT_CERT_URLS = [
  "https://www.apple.com/certificateauthority/AppleRootCA-G3.cer",
  "https://www.apple.com/appleca/AppleIncRootCertificate.cer",
];

let roots: Uint8Array[] | null = null;
async function getRoots(): Promise<Uint8Array[]> {
  if (roots) return roots;
  roots = await Promise.all(ROOT_CERT_URLS.map(async (u) => {
    const r = await fetch(u);
    if (!r.ok) throw new Error(`root cert ${u}: ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  }));
  return roots;
}

// 本番と Sandbox（TestFlight・審査）の両方を受け付ける
const ENVIRONMENTS = ["Production", "Sandbox"];

export async function verifyTransaction(jws: string): Promise<Transaction> {
  const t = await verifyAppleJws(jws, await getRoots()) as Transaction;
  if (t.bundleId !== BUNDLE_ID) throw new Error("bundle id mismatch");
  if (!ENVIRONMENTS.includes(t.environment ?? "")) throw new Error("unknown environment");
  return t;
}

export async function verifyNotification(signedPayload: string) {
  const n = await verifyAppleJws(signedPayload, await getRoots()) as {
    data?: { bundleId?: string; appAppleId?: number; environment?: string; signedTransactionInfo?: string };
  };
  const d = n.data ?? {};
  if (d.bundleId !== BUNDLE_ID) throw new Error("bundle id mismatch");
  if (!ENVIRONMENTS.includes(d.environment ?? "")) throw new Error("unknown environment");
  if (d.environment === "Production" && d.appAppleId !== APP_APPLE_ID) throw new Error("app id mismatch");
  return n;
}

/** トランザクションから会員状態を決めて profiles に書く。書いた状態を返す */
export async function applyTransaction(t: Transaction, userId: string) {
  const expires = t.expiresDate ? new Date(t.expiresDate) : null;
  const active = !!t.productId && PRODUCT_IDS.includes(t.productId) && t.bundleId === BUNDLE_ID &&
    !t.revocationDate && !!expires && expires.getTime() > Date.now();
  const row = active
    ? { plan: "plus", plan_expires_at: expires!.toISOString() }
    : { plan: "free", plan_expires_at: expires ? expires.toISOString() : null };
  const { error } = await admin().from("profiles").update(row).eq("id", userId);
  if (error) throw error;
  return row;
}
