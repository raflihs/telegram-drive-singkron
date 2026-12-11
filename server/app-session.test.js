import { describe, expect, it } from "vitest";
import { APP_SESSION_LIFETIME_MS, createAppSessionToken, getAppSessionExpiry } from "./app-session.mjs";

describe("app sessions", () => {
  it("remains valid for three days across server restarts", () => {
    const now = 1_800_000_000_000;
    const { token, expiresAt } = createAppSessionToken("a-strong-test-password", now);

    expect(expiresAt).toBe(now + APP_SESSION_LIFETIME_MS);
    expect(getAppSessionExpiry(token, "a-strong-test-password", now)).toBe(expiresAt);
    expect(getAppSessionExpiry(token, "a-strong-test-password", expiresAt)).toBeUndefined();
  });

  it("rejects tampered tokens and a different application password", () => {
    const { token } = createAppSessionToken("a-strong-test-password", 1_800_000_000_000);

    expect(getAppSessionExpiry(`${token}x`, "a-strong-test-password", 1_800_000_000_001)).toBeUndefined();
    expect(getAppSessionExpiry(token, "another-strong-password", 1_800_000_000_001)).toBeUndefined();
  });
});
