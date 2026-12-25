import type { gmail_v1 } from "@googleapis/gmail";
import { ShownError } from "@wla/shared";

// Reading and writing the email format itself. Nothing here talks to Gmail.

export type Recipient = { name: string; address: string | null }; // null: only a name is known
export type Mail = { from: string; to: string; cc?: string; bcc?: string; subject: string; body: string };

const ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const MAX_READ = 50_000;
const ONE_RECIPIENT = /("[^"]*"|[^",;])+/g;

/** Line breaks in a header could add another header, such as a hidden Bcc. */
function checkHeader(label: string, text: string): string {
  if (/[\p{Cc}\u2028\u2029]/u.test(text)) throw new ShownError(`The ${label} contains a line break or control character.`);
  if (text.length > 500) throw new ShownError(`The ${label} is too long.`);
  return text.trim();
}

/** Splits `Name <address>, address, Name`. Anything with an @ must be a valid address. */
export function parseRecipients(text: string): Recipient[] {
  const items = checkHeader("recipient", text).match(ONE_RECIPIENT) ?? [];
  return items.map((item) => item.trim()).filter(Boolean).map((item) => {
    const full = /^([^<>]*)<([^<>]*)>$/.exec(item);
    const name = (full ? full[1]! : item.includes("@") ? "" : item).replaceAll('"', "").trim();
    const address = full ? full[2]!.trim() : item.includes("@") ? item : null;
    if (address !== null && !ADDRESS.test(address)) throw new ShownError(`"${address}" is not a valid email address.`);
    return { name, address };
  });
}

/** The people in a header of an existing message. Entries in an unusual form are left out. */
export function knownPeople(header: string): { name: string; address: string }[] {
  return (header.replace(/\s+/g, " ").match(ONE_RECIPIENT) ?? []).flatMap((item) => {
    try {
      return parseRecipients(item).flatMap(({ name, address }) => (address ? [{ name, address }] : []));
    } catch {
      return [];
    }
  });
}

// Text other than plain ASCII is written as base64 "encoded words" that keep each line under 76 characters (RFC 2047)
function encodeWords(text: string): string {
  if (/^[ -~]*$/.test(text) && !text.includes("=?")) return text;
  const words: string[] = [];
  let word = "";
  for (const character of text) {
    if (Buffer.byteLength(word + character) > 39) {
      words.push(word);
      word = "";
    }
    word += character;
  }
  return [...words, word].map((part) => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`).join("\r\n ");
}

const writeRecipients = (text: string) =>
  parseRecipients(text).filter((person) => person.address).map(({ name, address }) => {
    if (!name) return address;
    const encoded = encodeWords(name);
    return `${encoded === name ? `"${name.replaceAll("\\", "")}"` : encoded} <${address}>`;
  }).join(",\r\n ");

/** The complete message in the form Gmail's `raw` field expects. */
export function buildMail(mail: Mail): string {
  const recipients = (["to", "cc", "bcc"] as const)
    .map((field) => [field[0]!.toUpperCase() + field.slice(1), writeRecipients(mail[field] ?? "")])
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${value}`);
  const body = Buffer.from(mail.body.replace(/\r\n?|\n/g, "\r\n")).toString("base64").replace(/.{76}(?=.)/g, "$&\r\n");
  return Buffer.from([
    `From: ${writeRecipients(mail.from)}`,
    ...recipients,
    `Subject: ${encodeWords(checkHeader("subject", mail.subject))}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n")).toString("base64url");
}

function decode(bytes: Buffer, charset = "utf-8"): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return bytes.toString("latin1"); // unknown character set
    }
  }
}

export function readHeader(message: gmail_v1.Schema$Message, name: string): string {
  const value = message.payload?.headers?.find((header) => header.name?.toLowerCase() === name)?.value ?? "";
  return value.replace(/=\?([\w-]+)\?([bq])\?([^?]*)\?=(?:\s+(?==\?))?/gi, (_all, charset: string, kind: string, data: string) =>
    decode(kind.toLowerCase() === "b"
      ? Buffer.from(data, "base64")
      : Buffer.from(data.replaceAll("_", " ").replace(/=([0-9a-f]{2})/gi, (_hex, code: string) => String.fromCharCode(parseInt(code, 16))), "latin1"), charset));
}

function htmlToText(html: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<(blockquote|div class="gmail_quote)[\s\S]*/i, "") // the quoted earlier message
    .replace(/\s+/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)\b[^>]*>\s*/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d{1,6})|(\w+));/g, (all, code?: string, name?: string) => (code ? String.fromCodePoint(Number(code)) : named[name!] ?? all));
}

function allParts(part: gmail_v1.Schema$MessagePart | undefined, depth = 0): gmail_v1.Schema$MessagePart[] {
  if (!part || depth > 20) return [];
  return [part, ...(part.parts ?? []).flatMap((child) => allParts(child, depth + 1))];
}

export const hasAttachments = (message: gmail_v1.Schema$Message) => allParts(message.payload).some((part) => part.filename);

/** The message as plain text. The HTML version is used only when there is no plain one. */
export function readBody(message: gmail_v1.Schema$Message): string {
  const texts = (type: string) => allParts(message.payload)
    .filter((part) => part.mimeType === type && !part.filename && part.body?.data)
    .map((part) => {
      const charset = /charset="?([\w-]+)/i.exec(part.headers?.find((header) => header.name?.toLowerCase() === "content-type")?.value ?? "")?.[1];
      return decode(Buffer.from(part.body!.data!, "base64url"), charset).slice(0, MAX_READ);
    })
    .join("\n");
  const plain = texts("text/plain");
  return (plain.trim() ? plain : htmlToText(texts("text/html"))).replace(/\r\n?/g, "\n").trim();
}

/** Drops the earlier message quoted below a reply, and anything after the standard "-- " signature line. */
export function ownWords(text: string): string {
  const end = text.search(/^(On [^\n]{5,200}(\n[^\n]{0,200})?wrote:[ \t]*$|-{2,} ?Original Message|_{20,}$|-- ?$)/m);
  return (end < 0 ? text : text.slice(0, end)).replace(/^>.*\n?/gm, "").trim();
}
