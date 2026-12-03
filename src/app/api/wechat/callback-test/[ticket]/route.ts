import { getWeChatTestSecret, readWeChatCallbackTest, verifyWeChatSignature, weChatSignature } from "@/lib/wechat/callback-test";
import { decryptWeChatMessage, encryptWeChatMessage, readWeChatXml, WECHAT_CALLBACK_MAX_BYTES } from "@/lib/wechat/callback-message";

export const runtime = "nodejs";

type Context = { params: Promise<{ ticket: string }> };

function text(body: string, status = 200) {
  return new Response(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function testFor({ params }: Context) {
  const secret = getWeChatTestSecret();
  return secret ? readWeChatCallbackTest((await params).ticket, secret) : null;
}

function callbackQuery(request: Request) {
  const query = new URL(request.url).searchParams;
  const timestamp = query.get("timestamp");
  const nonce = query.get("nonce");
  if (!timestamp || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      !nonce || !/^[a-zA-Z0-9_-]{1,128}$/.test(nonce)) {
    return null;
  }
  return { query, timestamp, nonce };
}

export async function GET(request: Request, context: Context) {
  const test = await testFor(context);
  if (!test) return text("Unknown or expired WeChat test", 404);
  const callback = callbackQuery(request);
  if (!callback) return text("Invalid callback", 403);

  const { query, timestamp, nonce } = callback;
  const echo = query.get("echostr");
  if (!echo || echo.length > 256 ||
    !verifyWeChatSignature(query.get("signature"), test.token, timestamp, nonce)) {
    return text("Invalid callback", 403);
  }
  return text(echo);
}

export async function POST(request: Request, context: Context) {
  const test = await testFor(context);
  if (!test) return text("Unknown or expired WeChat test", 404);
  const callback = callbackQuery(request);
  if (!callback) return text("Invalid callback", 403);
  if (Number(request.headers.get("content-length")) > WECHAT_CALLBACK_MAX_BYTES) {
    return text("Message too large", 413);
  }

  const { query, timestamp, nonce } = callback;
  const xml = await request.text().catch(() => "");
  const encrypted = readWeChatXml(xml)?.get("Encrypt");
  if (!encrypted ||
    !verifyWeChatSignature(query.get("msg_signature"), test.token, timestamp, nonce, encrypted)) {
    return text("Invalid encrypted callback", 403);
  }

  const decrypted = decryptWeChatMessage(encrypted, test.key, test.appId);
  const message = decrypted ? readWeChatXml(decrypted) : null;
  if (!message) return text("Invalid encrypted callback", 403);
  if (message.get("MsgType") !== "text" || message.get("Content")?.trim() !== test.testMessage) {
    return text("success");
  }

  const sender = message.get("FromUserName");
  const recipient = message.get("ToUserName");
  if (!sender || !/^[a-zA-Z0-9_-]{7,128}$/.test(sender) ||
    !recipient || !/^[a-zA-Z0-9_@-]{1,128}$/.test(recipient)) {
    return text("Invalid sender or recipient", 400);
  }

  const replyTime = String(Math.floor(Date.now() / 1000));
  const replyText = "Crazy Hikers 回调测试成功，已收到 OpenID，末六位 " + sender.slice(-6);
  const reply = [
    "<xml>",
    "<ToUserName><![CDATA[" + sender + "]]></ToUserName>",
    "<FromUserName><![CDATA[" + recipient + "]]></FromUserName>",
    "<CreateTime>" + replyTime + "</CreateTime>",
    "<MsgType><![CDATA[text]]></MsgType>",
    "<Content><![CDATA[" + replyText + "]]></Content>",
    "</xml>",
  ].join("");
  const encryptedReply = encryptWeChatMessage(reply, test.key, test.appId);
  const replySignature = weChatSignature(test.token, replyTime, nonce, encryptedReply);
  const envelope = [
    "<xml>",
    "<Encrypt><![CDATA[" + encryptedReply + "]]></Encrypt>",
    "<MsgSignature><![CDATA[" + replySignature + "]]></MsgSignature>",
    "<TimeStamp>" + replyTime + "</TimeStamp>",
    "<Nonce><![CDATA[" + nonce + "]]></Nonce>",
    "</xml>",
  ].join("");

  return new Response(envelope, {
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" },
  });
}
