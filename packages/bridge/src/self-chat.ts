import { getBinaryNodeChild, jidNormalizedUser, NACK_REASONS, type BinaryNode, type WASocket } from "baileys";

/** My own account: a phone number ID and, on newer accounts, a second ID ending in "@lid". */
export type Me = { id: string; lid?: string };

/** Compares the whole ID. The library's areJidsSameUser ignores the part after "@", so a group could pass as me. */
export function isMe(jid: string | null | undefined, me: Me | undefined): boolean {
  const id = jidNormalizedUser(jid ?? undefined);
  return !!me && id !== "" && (id === jidNormalizedUser(me.id) || id === jidNormalizedUser(me.lid));
}

/** The only chat this program can send to. My self-chat arrives under the "@lid" ID, so that one comes first. */
export const mySelfChat = (me: Me) => jidNormalizedUser(me.lid ?? me.id);

/** Library settings that drop other chats before decryption and never download history. */
export const onlyMyChat = (getMe: () => Me | undefined) => ({
  shouldIgnoreJid: (jid: string) => !isMe(jid, getMe()), // until my own ID is known, this is every chat
  shouldSyncHistoryMessage: () => false,
  syncFullHistory: false,
});

/**
 * Closes two gaps the settings above leave open in Baileys 7.2.4:
 * - what I type to Meta AI passes as my self-chat, because the library only checks the sender in that case;
 * - when told that my groups changed, it downloads the details of every group.
 */
export function closeOtherChats(socket: WASocket, getMe: () => Me | undefined, onMyMessage: (node: BinaryNode) => void): void {
  const intercept = (event: string, allowed: (node: BinaryNode) => boolean, dropped: (node: BinaryNode) => unknown) => {
    const handlers = socket.ws.listeners(event);
    // Fails closed: a changed library must not leave the check guarding nothing
    if (handlers.length === 0) throw new Error(`Baileys no longer handles ${event}, so other chats cannot be closed`);
    socket.ws.removeAllListeners(event);
    socket.ws.on(event, async (node: BinaryNode) => {
      if (!allowed(node)) await dropped(node);
      else await Promise.all(handlers.map((handle) => handle(node)));
    });
  };

  intercept(
    "CB:message",
    (node) => {
      const { from, recipient } = node.attrs;
      if (!isMe(from, getMe()) || (recipient !== undefined && !isMe(recipient, getMe()))) return false;
      onMyMessage(node);
      return true;
    },
    (node) => socket.sendMessageAck(node, NACK_REASONS.UnhandledError), // the library's own answer for an ignored chat
  );
  intercept("CB:ib,,dirty", (node) => getBinaryNodeChild(node, "dirty")?.attrs.type === "account_sync", () => {});
}
