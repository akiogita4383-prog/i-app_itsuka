// Apple の署名付きデータ（StoreKit 2 のトランザクション・サーバー通知。x5c 付きの JWS）を検証する。
// Apple の公式ライブラリは Supabase の実行環境（Deno）に無い Node の機能（X509Certificate.toString）を使うため動かない。
// ここは WebCrypto と最小限の DER 読み取りだけで書いているので、Deno でもブラウザでも同じように動く。
//
// 確かめること（Apple の公式ライブラリと同じ）
//   - 証明書は [leaf, intermediate, root] の3枚で、root が信頼する Apple のルート証明書と1バイト残らず同じ
//   - intermediate は root が、leaf は intermediate が署名している（発行者名も一致）
//   - intermediate は CA で Apple の中間証明書の印（OID）を持ち、leaf は App Store の署名用の印を持つ
//   - 署名した日時（signedDate）に3枚とも有効期限内
//   - JWS 本体の署名（ES256）が leaf の鍵で正しい

export const APPLE_LEAF_OID = "1.2.840.113635.100.6.11.1";
export const APPLE_INTERMEDIATE_OID = "1.2.840.113635.100.6.2.1";

const OID_ECDSA_SHA256 = "1.2.840.10045.4.3.2";
const OID_ECDSA_SHA384 = "1.2.840.10045.4.3.3";
const OID_EC_PUBLIC_KEY = "1.2.840.10045.2.1";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const CURVES = {
  "1.2.840.10045.3.1.7": { name: "P-256", size: 32 },
  "1.3.132.0.34": { name: "P-384", size: 48 },
};

/* ---------- DER ---------- */
function readTLV(buf, pos) {
  if (pos + 2 > buf.length) throw new Error("DER: truncated");
  const tag = buf[pos];
  let len = buf[pos + 1];
  let off = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4) throw new Error("DER: bad length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[off + i];
    off += n;
  }
  const end = off + len;
  if (end > buf.length) throw new Error("DER: truncated");
  return { tag, end, bytes: buf.subarray(pos, end), body: buf.subarray(off, end) };
}
function children(node) {
  const out = [];
  for (let p = 0; p < node.body.length;) {
    const t = readTLV(node.body, p);
    out.push(t);
    p = t.end;
  }
  return out;
}
function oidOf(node) {
  if (node.tag !== 0x06) throw new Error("DER: not an OID");
  const b = node.body;
  const parts = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) { parts.push(v); v = 0; }
  }
  return parts.join(".");
}
function timeOf(node) {
  const s = new TextDecoder().decode(node.body);
  const m = node.tag === 0x17
    ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s)
    : node.tag === 0x18 ? /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s) : null;
  if (!m) throw new Error("DER: bad time");
  let y = Number(m[1]);
  if (node.tag === 0x17) y += y < 50 ? 2000 : 1900;
  return new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
}

/* ---------- X.509 ---------- */
export function parseCertificate(der) {
  const cert = readTLV(der, 0);
  if (cert.tag !== 0x30 || cert.end !== der.length) throw new Error("x509: bad certificate");
  const [tbs, sigAlg, sigVal] = children(cert);
  const t = children(tbs);
  let i = t[0].tag === 0xa0 ? 1 : 0;   // version
  i++;                                 // serialNumber
  i++;                                 // signature（tbs 内のアルゴリズム）
  const issuer = t[i++], validity = t[i++], subject = t[i++], spki = t[i++];
  const exts = new Map();
  for (; i < t.length; i++) {
    if (t[i].tag !== 0xa3) continue;
    for (const e of children(children(t[i])[0])) {
      const c = children(e);
      exts.set(oidOf(c[0]), c[c.length - 1].body);
    }
  }
  const [notBefore, notAfter] = children(validity).map(timeOf);
  const keyAlg = children(children(spki)[0]);
  return {
    raw: der,
    tbs: tbs.bytes,
    sigAlg: oidOf(children(sigAlg)[0]),
    sig: sigVal.body.subarray(1),        // BIT STRING の先頭は未使用ビット数
    issuer: issuer.bytes,
    subject: subject.bytes,
    spki: spki.bytes,
    keyAlg: oidOf(keyAlg[0]),
    curve: keyAlg[1] && keyAlg[1].tag === 0x06 ? oidOf(keyAlg[1]) : null,
    notBefore,
    notAfter,
    exts,
  };
}
function isCA(cert) {
  const v = cert.exts.get(OID_BASIC_CONSTRAINTS);
  if (!v) return false;
  const first = children(readTLV(v, 0))[0];
  return !!first && first.tag === 0x01 && first.body[0] !== 0;
}
function curveOf(cert) {
  const c = cert.keyAlg === OID_EC_PUBLIC_KEY && CURVES[cert.curve];
  if (!c) throw new Error("x509: unsupported key");
  return c;
}
function importKey(cert) {
  return crypto.subtle.importKey("spki", cert.spki, { name: "ECDSA", namedCurve: curveOf(cert).name }, false, ["verify"]);
}
// 証明書の ECDSA 署名（DER の SEQUENCE{r, s}）を WebCrypto の形（r||s）にする
function derSigToRaw(sig, size) {
  const [r, s] = children(readTLV(sig, 0));
  const out = new Uint8Array(size * 2);
  for (const [n, at] of [[r, 0], [s, size]]) {
    let b = n.body;
    while (b.length > size && b[0] === 0) b = b.subarray(1);
    if (b.length > size) throw new Error("x509: bad signature");
    out.set(b, at + size - b.length);
  }
  return out;
}
async function signedBy(child, parent) {
  const hash = child.sigAlg === OID_ECDSA_SHA256 ? "SHA-256" : child.sigAlg === OID_ECDSA_SHA384 ? "SHA-384" : null;
  if (!hash) throw new Error("x509: unsupported signature algorithm");
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash }, await importKey(parent),
    derSigToRaw(child.sig, curveOf(parent).size), child.tbs);
  if (!ok) throw new Error("x509: chain signature invalid");
}

/* ---------- JWS ---------- */
function b64(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const json = (s) => JSON.parse(new TextDecoder().decode(b64(s)));

/**
 * Apple の JWS を検証して中身（payload）を返す。正しくなければ例外。
 * @param {string} jws
 * @param {Uint8Array[]} trustedRoots 信頼するルート証明書（DER）
 * @param {{ date?: Date }} [opts] 有効期限を判定する日時。省略時は payload.signedDate（なければ今）
 */
export async function verifyAppleJws(jws, trustedRoots, opts = {}) {
  const parts = String(jws || "").split(".");
  if (parts.length !== 3) throw new Error("jws: malformed");
  const header = json(parts[0]);
  if (header.alg !== "ES256") throw new Error("jws: unsupported alg");
  if (!Array.isArray(header.x5c) || header.x5c.length !== 3) throw new Error("jws: x5c must have 3 certificates");
  const [leaf, inter, root] = header.x5c.map((c) => parseCertificate(b64(c)));

  if (!trustedRoots.some((r) => same(r, root.raw))) throw new Error("x509: untrusted root");
  if (!same(leaf.issuer, inter.subject) || !same(inter.issuer, root.subject)) throw new Error("x509: issuer mismatch");
  if (!isCA(inter)) throw new Error("x509: intermediate is not a CA");
  if (!inter.exts.has(APPLE_INTERMEDIATE_OID)) throw new Error("x509: not an Apple intermediate");
  if (!leaf.exts.has(APPLE_LEAF_OID)) throw new Error("x509: not an App Store signing certificate");

  const payload = json(parts[1]);
  const at = opts.date || (typeof payload.signedDate === "number" ? new Date(payload.signedDate) : new Date());
  for (const c of [leaf, inter, root]) {
    if (at < c.notBefore || at > c.notAfter) throw new Error("x509: certificate not valid at signing time");
  }
  await signedBy(inter, root);
  await signedBy(leaf, inter);

  if (curveOf(leaf).name !== "P-256") throw new Error("jws: leaf key must be P-256");
  const sig = b64(parts[2]);
  if (sig.length !== 64) throw new Error("jws: bad signature length");
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await importKey(leaf), sig,
    new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) throw new Error("jws: signature invalid");
  return payload;
}
