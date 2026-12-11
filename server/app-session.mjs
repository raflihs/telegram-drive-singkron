import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const APP_SESSION_LIFETIME_MS = 3 * 24 * 60 * 60 * 1000;

export function createAppSessionToken(secret, now = Date.now()) {
  const expiresAt = now + APP_SESSION_LIFETIME_MS;
  const payload = `${expiresAt}.${randomBytes(32).toString("base64url")}`;
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return { token: `${payload}.${signature}`, expiresAt };
}

export function getAppSessionExpiry(token, secret, now = Date.now()) {
  if (typeof token !== "string") return undefined;
  const [expiresAtText, nonce, signature, ...extra] = token.split(".");
  if (
    extra.length ||
    !/^\d+$/.test(expiresAtText || "") ||
    !/^[A-Za-z0-9_-]{43}$/.test(nonce || "") ||
    !/^[A-Za-z0-9_-]{43}$/.test(signature || "")
  ) return undefined;

  const expiresAt = Number(expiresAtText);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return undefined;
  const payload = `${expiresAtText}.${nonce}`;
  const expected = createHmac("sha256", secret).update(payload).digest();
  const supplied = Buffer.from(signature, "base64url");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return undefined;
  return expiresAt;
}
