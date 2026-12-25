import { initAuthCreds, jidDecode, type AuthenticationCreds, type AuthenticationState, type SignalDataType } from "baileys";
import type { Store } from "./store.ts";

// Never saved. Groups need "sender-key"; "app-state" holds my contact names and chat list, which cannot be read without its key.
const NEVER_SAVED = new Set<SignalDataType>(["sender-key", "sender-key-memory", "app-state-sync-key", "app-state-sync-version"]);

/** The WhatsApp login, in the form Baileys expects, saved encrypted. */
export function openSession({ db, name, seal, unseal }: Store) {
  const select = db.prepare("SELECT value FROM session WHERE name = ?");
  const upsert = db.prepare("INSERT INTO session (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value");
  const remove = db.prepare("DELETE FROM session WHERE name = ?");
  const read = (key: string) => {
    const row = select.get(name(key)) as { value: Uint8Array } | undefined;
    return row && unseal(row.value);
  };

  const creds: AuthenticationCreds = read("creds") ?? initAuthCreds();

  /** Every record except the numbered one-time keys starts with the number of the account it is about. */
  const isAboutMe = (id: string) => {
    const number = /^\d+/.exec(id)?.[0];
    return number !== undefined && [creds.me?.id, creds.me?.lid].some((jid) => jidDecode(jid)?.user === number);
  };

  const state: AuthenticationState = {
    creds,
    keys: {
      get(type, ids) {
        return Object.fromEntries(ids.map((id) => [id, read(`${type}|${id}`)]).filter(([, value]) => value !== undefined));
      },
      set(data) {
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const [type, records] of Object.entries(data) as [SignalDataType, Record<string, unknown>][]) {
            for (const [id, value] of Object.entries(records)) {
              if (value === null || value === undefined) remove.run(name(`${type}|${id}`));
              else if (!NEVER_SAVED.has(type) && (type === "pre-key" || isAboutMe(id))) upsert.run(name(`${type}|${id}`), seal(value));
            }
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };

  return {
    state,
    saveCreds: () => void upsert.run(name("creds"), seal(creds)),
    /** True once pairing has finished; before that there is a number but no signed account. */
    linked: () => !!creds.me && !!creds.account && !read("ended"),
    /** WhatsApp ended the link. Connecting again with it could put my number at risk, so only a new pairing helps. */
    markEnded: () => void upsert.run(name("ended"), seal(true)),
  };
}

export type Session = ReturnType<typeof openSession>;

/** Forgets the link, so that pairing can start again. */
export const clearSession = ({ db }: Store) => db.exec("DELETE FROM session");
