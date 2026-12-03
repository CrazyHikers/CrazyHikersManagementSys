import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWeChatCallbackTest } from "@/lib/wechat/callback-test";
import { decryptWeChatMessage, encryptWeChatMessage, readWeChatXml } from "@/lib/wechat/callback-message";
import { GET, POST } from "./route";

const appId = "wx0123456789abcdef";
const secret = "test-only-auth-secret";
const time = new Date("2026-12-03T18:00:00.000Z");
const timestamp = String(time.getTime() / 1000);
const nonce = "581651";

function sign(...fields: string[]) {
  return createHash("sha1").update(fields.sort().join("")).digest("hex");
}

function testContext(ticket: string) {
  return { params: Promise.resolve({ ticket }) };
}

function requestFor(query: Record<string, string>, body?: string) {
  const url = new URL("https://crazyhikers.ch/api/wechat/callback-test/ticket");
  url.search = new URLSearchParams({ timestamp, nonce, ...query }).toString();
  return new Request(url, body ? { method: "POST", body } : undefined);
}

function receivedText(content: string) {
  return "<xml><ToUserName><![CDATA[gh_crazyhikers]]></ToUserName>" +
    "<FromUserName><![CDATA[oWechatUser123456]]></FromUserName>" +
    "<MsgType><![CDATA[text]]></MsgType><Content><![CDATA[" + content + "]]></Content></xml>";
}

function signedMessage({ content, appId: account = appId, signature }: {
  content?: string;
  appId?: string;
  signature?: string;
} = {}) {
  const test = createWeChatCallbackTest(appId, secret)!;
  const encrypted = encryptWeChatMessage(receivedText(content ?? test.testMessage), test.key, account);
  const messageSignature = signature ?? sign(test.token, timestamp, nonce, encrypted);
  const envelope = "<xml><Encrypt><![CDATA[" + encrypted + "]]></Encrypt></xml>";
  return { test, request: requestFor({ msg_signature: messageSignature, encrypt_type: "aes" }, envelope) };
}

describe("WeChat callback test", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(time);
    vi.stubEnv("AUTH_SECRET", secret);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("returns the unmodified value in a signed server verification challenge", async () => {
    const test = createWeChatCallbackTest(appId, secret)!;
    expect(test.encodingAESKey).toHaveLength(43);
    const challenge = requestFor({ signature: sign(test.token, timestamp, nonce), echostr: "190013" });
    const response = await GET(challenge, testContext(test.ticket));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("190013");
  });

  it("rejects an invalid signature, altered ticket, and expired configuration", async () => {
    const test = createWeChatCallbackTest(appId, secret)!;
    const challenge = requestFor({ signature: sign(test.token, timestamp, nonce), echostr: "190013" });
    const invalidSignature = requestFor({ signature: "0".repeat(40), echostr: "190013" });
    expect((await GET(invalidSignature, testContext(test.ticket))).status).toBe(403);
    expect((await GET(challenge, testContext(test.ticket + "a"))).status).toBe(404);
    vi.setSystemTime(test.expiresAt);
    expect((await GET(challenge, testContext(test.ticket))).status).toBe(404);
  });

  it("returns an encrypted passive reply to the sender with only the OpenID suffix in its text", async () => {
    const { test, request } = signedMessage();
    const response = await POST(request, testContext(test.ticket));
    expect(response.status).toBe(200);

    const envelope = readWeChatXml(await response.text())!;
    const encrypted = envelope.get("Encrypt")!;
    const reply = readWeChatXml(decryptWeChatMessage(encrypted, test.key, appId)!)!;
    expect(envelope.get("MsgSignature")).toBe(sign(test.token, envelope.get("TimeStamp")!, envelope.get("Nonce")!, encrypted));
    expect(reply.get("ToUserName")).toBe("oWechatUser123456");
    expect(reply.get("FromUserName")).toBe("gh_crazyhikers");
    expect(reply.get("Content")).toContain("末六位 123456");
    expect(reply.get("Content")).not.toContain("oWechatUser");
  });

  it("acknowledges unrelated messages without sending a reply", async () => {
    const { test, request } = signedMessage({ content: "普通消息" });
    const response = await POST(request, testContext(test.ticket));
    expect(await response.text()).toBe("success");
  });

  it("rejects signatures and ciphertext addressed to a different account", async () => {
    const badSignature = signedMessage({ signature: "0".repeat(40) });
    const otherAccount = signedMessage({ appId: "wxfedcba9876543210" });
    expect((await POST(badSignature.request, testContext(badSignature.test.ticket))).status).toBe(403);
    expect((await POST(otherAccount.request, testContext(otherAccount.test.ticket))).status).toBe(403);
  });
});
