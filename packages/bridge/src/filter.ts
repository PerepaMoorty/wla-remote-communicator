import { extractMessageContent, getContentType, proto, toNumber, type WAMessage } from "baileys";
import { AGENT_ID_PREFIX, readMarker, REPLY_PREFIX, type Incoming } from "@wla/shared";
import { isMe, type Me } from "./self-chat.ts";

const { ProtocolMessage, SecretEncryptedMessage } = proto.Message;

/** Turns a WhatsApp message into something for control, or null if it must be ignored. The sound of a voice note is added later. */
export function readMessage(message: WAMessage, me: Me | undefined, marker: string): Incoming | null {
  const { id, fromMe, remoteJid } = message.key;
  if (!id || !fromMe || !isMe(remoteJid, me)) return null;
  if (id.startsWith(AGENT_ID_PREFIX)) return null; // sent by this program

  const content = extractMessageContent(message.message);
  const kind = getContentType(content);
  if (!content || !kind) return null;

  const change = content.protocolMessage; // mostly WhatsApp's own housekeeping
  if (change) {
    if (!change.key?.id) return null;
    if (change.type === ProtocolMessage.Type.MESSAGE_EDIT) return { kind: "edited", id: change.key.id };
    if (change.type === ProtocolMessage.Type.REVOKE) return { kind: "deleted", id: change.key.id };
    return null;
  }
  const hidden = content.secretEncryptedMessage; // the newer form of an edit
  if (hidden) {
    const edited = hidden.secretEncType === SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT && hidden.targetMessageKey?.id;
    return edited ? { kind: "edited", id: edited } : null;
  }

  const part = content[kind] as string | { contextInfo?: proto.IContextInfo | null; caption?: string | null } | null | undefined;
  const details = part && typeof part === "object" ? part : {};
  const answered = details.contextInfo?.stanzaId;
  const replyTo = answered?.startsWith(AGENT_ID_PREFIX) ? answered : null;
  const sentAt = toNumber(message.messageTimestamp) * 1000;

  const text = content.conversation ?? content.extendedTextMessage?.text;
  if (typeof text === "string") {
    if (text.startsWith(REPLY_PREFIX)) return null;
    const request = readMarker(text, marker);
    if (request === null && !replyTo) return null;
    return { kind: "text", id, sentAt, text: request ?? text, marked: request !== null, replyTo };
  }
  if (content.audioMessage?.ptt) return { kind: "voice", id, sentAt, audio: "", replyTo };
  if (replyTo || readMarker(details.caption ?? "", marker) !== null) return { kind: "attachment", id, sentAt, replyTo };
  return null;
}
