// Apple のプッシュ通知（APNs）を送る。認証は .p8 の鍵で作る JWT（ES256）。WebCrypto だけで動く。
// サーバーの秘密の値：APNS_KEY_P8（.p8 ファイルの中身）、APNS_KEY_ID（鍵ID）、APNS_TEAM_ID（チームID）
// TestFlight と App Store のアプリは本番の宛先（api.push.apple.com）。Xcode から直接入れた開発版だけ APNS_HOST=api.sandbox.push.apple.com
import { BUNDLE_ID } from "./apple.ts";

const HOST = Deno.env.get("APNS_HOST") ?? "api.push.apple.com";
const KEY_P8 = Deno.env.get("APNS_KEY_P8") ?? "";
const KEY_ID = Deno.env.get("APNS_KEY_ID") ?? "";
const TEAM_ID = Deno.env.get("APNS_TEAM_ID") ?? "";

export const apnsReady = () => !!(KEY_P8 && KEY_ID && TEAM_ID);

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

let cached: { jwt: string; at: number } | null = null;
async function token(): Promise<string> {
  // Apple は20〜60分ごとに作り直すよう求めている
  if (cached && Date.now() - cached.at < 40 * 60_000) return cached.jwt;
  const pem = KEY_P8.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = enc({ alg: "ES256", kid: KEY_ID });
  const body = enc({ iss: TEAM_ID, iat: Math.floor(Date.now() / 1000) });
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`)));
  cached = { jwt: `${head}.${body}.${b64url(sig)}`, at: Date.now() };
  return cached.jwt;
}

/** 送る。gone=true はその宛先がもう使えない（アプリが消された など） */
export async function sendPush(deviceToken: string, msg: { title: string; body: string; data?: Record<string, string> }) {
  const res = await fetch(`https://${HOST}/3/device/${deviceToken}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${await token()}`,
      "apns-topic": BUNDLE_ID,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    },
    body: JSON.stringify({ aps: { alert: { title: msg.title, body: msg.body }, sound: "default" }, ...(msg.data ?? {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) { await res.body?.cancel(); return { ok: true, gone: false }; }
  const reason = await res.json().then((j) => String(j.reason ?? ""), () => "");
  if (res.status === 403 && /ExpiredProviderToken|InvalidProviderToken/.test(reason)) cached = null;
  console.error("[apns]", res.status, reason);
  return { ok: false, gone: res.status === 410 || /BadDeviceToken|Unregistered|DeviceTokenNotForTopic/.test(reason) };
}
