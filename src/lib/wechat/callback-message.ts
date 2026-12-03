import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { SaxesParser } from "saxes";

export const WECHAT_CALLBACK_MAX_BYTES = 64 * 1024;

export function readWeChatXml(xml: string) {
  if (Buffer.byteLength(xml) > WECHAT_CALLBACK_MAX_BYTES) return null;

  const fields = new Map<string, string>();
  let depth = 0;
  let field = "";
  const parser = new SaxesParser();

  parser.on("doctype", () => { throw new Error("Unexpected XML declaration"); });
  parser.on("opentag", ({ name }) => {
    depth++;
    if (depth === 1 && name !== "xml") throw new Error("Unexpected XML root");
    if (depth === 2) {
      if (fields.has(name)) throw new Error("Duplicate message field");
      field = name;
      fields.set(field, "");
    }
  });
  parser.on("closetag", () => { depth--; });
  const append = (value: string) => {
    if (depth === 2) fields.set(field, (fields.get(field) ?? "") + value);
  };
  parser.on("text", append);
  parser.on("cdata", append);

  try {
    parser.write(xml).close();
    return fields;
  } catch {
    return null;
  }
}

// WeChat uses AES-256-CBC and 32-byte PKCS#7 padding. The plaintext
// starts with 16 random bytes and a 4-byte message length, then ends with AppID.
const paddingBlockSize = 32;

export function decryptWeChatMessage(encrypted: string, key: Buffer, appId: string) {
  try {
    const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
    decipher.setAutoPadding(false);
    const plain = Buffer.concat([decipher.update(encrypted, "base64"), decipher.final()]);
    if (plain.length < paddingBlockSize || plain.length % paddingBlockSize !== 0) return null;

    const padding = plain[plain.length - 1];
    if (padding < 1 || padding > paddingBlockSize ||
      !plain.subarray(plain.length - padding).every((byte) => byte === padding)) {
      return null;
    }

    const messageEnd = 20 + plain.readUInt32BE(16);
    const appIdBytes = Buffer.from(appId, "utf8");
    const unpaddedEnd = plain.length - padding;
    if (messageEnd + appIdBytes.length !== unpaddedEnd ||
      !plain.subarray(messageEnd, unpaddedEnd).equals(appIdBytes)) {
      return null;
    }
    return plain.toString("utf8", 20, messageEnd);
  } catch {
    return null;
  }
}

export function encryptWeChatMessage(xml: string, key: Buffer, appId: string) {
  const message = Buffer.from(xml, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(message.length);
  const plain = Buffer.concat([randomBytes(16), length, message, Buffer.from(appId, "utf8")]);
  const padding = paddingBlockSize - plain.length % paddingBlockSize;
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.update(Buffer.alloc(padding, padding)), cipher.final()]).toString("base64");
}
