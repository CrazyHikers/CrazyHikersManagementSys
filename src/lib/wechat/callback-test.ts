import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const WECHAT_APP_ID_PATTERN = "wx[a-z0-9]{16}";
const appIdPattern = new RegExp("^" + WECHAT_APP_ID_PATTERN + "$");
const ticketPattern = new RegExp(
  "^(" + WECHAT_APP_ID_PATTERN + ")\\.(\\d{10})\\.([a-f0-9]{24})\\.([a-f0-9]{64})$",
);
const testLifetimeSeconds = 2 * 60 * 60;

export function getWeChatTestSecret() {
  return process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
}

function derive(secret: string, purpose: string, value: string) {
  return createHmac("sha256", secret).update(["wechat-callback-test", purpose, value].join(":")).digest();
}

function equalHex(actual: string | null, expected: string) {
  return actual?.length === expected.length &&
    /^[a-f0-9]+$/.test(actual) &&
    timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function testSettings(secret: string, payload: string, appId: string) {
  const key = derive(secret, "aes-key", payload);
  const messageCode = derive(secret, "message", payload).toString("hex").slice(0, 8).toUpperCase();

  return {
    appId,
    key,
    encodingAESKey: key.toString("base64").slice(0, -1),
    token: derive(secret, "token", payload).toString("hex").slice(0, 32),
    testMessage: "CH-BIND-" + messageCode,
  };
}

export function createWeChatCallbackTest(appId: string, secret: string, now = Date.now()) {
  if (!appIdPattern.test(appId)) return null;

  const expiresAt = Math.floor(now / 1000) + testLifetimeSeconds;
  const payload = [appId, expiresAt, randomBytes(12).toString("hex")].join(".");
  const signature = derive(secret, "ticket", payload).toString("hex");

  return {
    ticket: payload + "." + signature,
    expiresAt: new Date(expiresAt * 1000),
    ...testSettings(secret, payload, appId),
  };
}

export function readWeChatCallbackTest(ticket: string, secret: string, now = Date.now()) {
  const match = ticketPattern.exec(ticket);
  if (!match) return null;

  const [, appId, expiresAt, random, signature] = match;
  const payload = [appId, expiresAt, random].join(".");
  const expiry = new Date(Number(expiresAt) * 1000);
  if (expiry.getTime() <= now ||
    !equalHex(signature, derive(secret, "ticket", payload).toString("hex"))) {
    return null;
  }

  return { ticket, expiresAt: expiry, ...testSettings(secret, payload, appId) };
}

export function weChatSignature(...values: string[]) {
  return createHash("sha1").update(values.sort().join("")).digest("hex");
}

export function verifyWeChatSignature(signature: string | null, ...values: string[]) {
  return equalHex(signature, weChatSignature(...values));
}
