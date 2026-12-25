import type { DatabaseSync } from "node:sqlite";
import { removeSecrets, ShownError, type Config, type Draft, type EmailSample, type Vault } from "@wla/shared";
import { checkRoot, explain, gmailCalls, gmailStore, guardedAuth, type GmailCalls } from "./gmail-client.ts";
import { buildMail, hasAttachments, knownPeople, ownWords, parseRecipients, readBody, readHeader } from "./gmail-mime.ts";

const MAX_SAMPLE = 4_000; // characters; enough to learn a style from
const NO_ADDRESS = "[address?]";

export type Gmail = {
  accounts(): string[];
  findSent(account: string, query: string, limit?: number): Promise<EmailSample[]>;
  createDraft(p: { account: string; to: string; subject: string; body: string }): Promise<Draft>;
  updateDraft(p: { draftId: string; to?: string; subject?: string; body?: string }): Promise<Draft>;
};

/** Drafts and sent mail in the configured accounts. There is no function that sends or deletes (SR-06). */
export function openGmail(options: { folder: string; vault: Vault; db: DatabaseSync; accounts: Config["gmailAccounts"]; rootUrl?: string }): Gmail {
  const { db, accounts } = options;
  const rootUrl = options.rootUrl === undefined ? undefined : checkRoot(options.rootUrl);
  const store = gmailStore(options.folder, options.vault);
  db.exec("CREATE TABLE IF NOT EXISTS gmail_drafts (draft_id TEXT PRIMARY KEY, account TEXT NOT NULL, created_at TEXT NOT NULL)");

  /** Runs one step in an account. The sign-in is read each time, so a new one works without a restart. */
  async function inAccount<T>(name: string, step: (calls: GmailCalls, account: Config["gmailAccounts"][number]) => Promise<T>): Promise<T> {
    const account = accounts.find((item) => item.alias.toLowerCase() === name.trim().toLowerCase());
    if (!account) {
      throw new ShownError(accounts.length
        ? `There is no Gmail account called "${name}". Accounts: ${accounts.map((item) => item.alias).join(", ")}.`
        : "No Gmail account is set up. Fix: follow docs/gmail-setup.md at the laptop.");
    }
    try {
      let token = store.token(account);
      const google = guardedAuth(store.client(account.alias), rootUrl);
      google.setCredentials({ refresh_token: token.refresh_token, access_token: token.access_token, expiry_date: token.expiry_date });
      google.on("tokens", (fresh) => {
        token = { ...token, access_token: fresh.access_token, expiry_date: fresh.expiry_date, refresh_token: fresh.refresh_token ?? token.refresh_token };
        store.saveToken(account.alias, token);
      });
      return await step(gmailCalls(google, rootUrl), account);
    } catch (error) {
      throw explain(account.alias, error);
    }
  }

  return {
    accounts: () => accounts.map((account) => account.alias),

    findSent: (account, query, limit = 5) => inAccount(account, async (calls) => {
      const ids = await calls.sentIds(query.replace(/\s+/g, " ").slice(0, 500), Math.min(Math.max(Math.trunc(limit), 1), 5));
      const messages = await Promise.all(ids.map((id) => calls.message(id)));
      return messages.map((message) => ({
        id: message.id!,
        date: new Date(Number(message.internalDate)).toISOString(),
        to: readHeader(message, "to"),
        subject: removeSecrets(readHeader(message, "subject")).text,
        text: removeSecrets(ownWords(readBody(message))).text.slice(0, MAX_SAMPLE),
      }));
    }),

    createDraft: (p) => inAccount(p.account, async (calls, account) => {
      const to = await resolveRecipients(calls, p.to);
      const draft = await calls.createDraft({ raw: buildMail({ from: account.address, to: to.header, subject: p.subject, body: p.body }) });
      if (!draft.id) throw new ShownError("Gmail did not confirm the draft. Check the Drafts folder before asking again.");
      db.prepare("INSERT OR REPLACE INTO gmail_drafts VALUES (?, ?, ?)").run(draft.id, account.alias, new Date().toISOString());
      return { draftId: draft.id, account: account.alias, to: to.shown, subject: p.subject, body: p.body };
    }),

    async updateDraft(p) {
      const row = db.prepare("SELECT account FROM gmail_drafts WHERE draft_id = ?").get(p.draftId);
      if (!row) throw new ShownError("I can only change drafts that I created, and this is not one of them.");
      return inAccount(String(row.account), async (calls, account) => {
        const gone = new ShownError("That draft is no longer in Gmail. It was sent or deleted, so nothing was changed.");
        const ifPresent = <T>(call: Promise<T>) => call.catch((error) => { throw error?.response?.status === 404 ? gone : error; });

        // Fields that are not given keep what is in Gmail now, including edits made there by hand
        const message = (await ifPresent(calls.draft(p.draftId))).message ?? {};
        if (!message.labelIds?.includes("DRAFT")) throw gone;
        if (hasAttachments(message)) throw new ShownError("This draft now has an attachment, which my change would remove. Please edit it in Gmail.");
        const current = { to: readHeader(message, "to"), subject: readHeader(message, "subject"), body: readBody(message) };
        const to = p.to === undefined ? { header: current.to, shown: current.to || NO_ADDRESS } : await resolveRecipients(calls, p.to);
        await ifPresent(calls.updateDraft(p.draftId, {
          threadId: message.threadId,
          raw: buildMail({
            from: readHeader(message, "from") || account.address, to: to.header, cc: readHeader(message, "cc"), bcc: readHeader(message, "bcc"),
            subject: p.subject ?? current.subject, body: p.body ?? current.body,
          }),
        }));
        return {
          draftId: p.draftId, account: account.alias, to: to.shown,
          subject: p.subject ?? removeSecrets(current.subject).text, body: p.body ?? removeSecrets(current.body).text,
        };
      });
    },
  };
}

/** `header` goes into the draft. `shown` also names the people whose address is still missing. */
async function resolveRecipients(calls: GmailCalls, text: string): Promise<{ header: string; shown: string }> {
  const people = await Promise.all(parseRecipients(text).map(async ({ name, address }) => {
    const found = address ?? (await findAddress(calls, name));
    if (found) return { header: name ? `"${name}" <${found}>` : found, shown: name ? `${name} <${found}>` : found };
    return { header: "", shown: /^\[|^$/.test(name) ? NO_ADDRESS : `[address for ${name}?]` };
  }));
  return {
    header: people.map((person) => person.header).filter(Boolean).join(", "),
    shown: people.map((person) => person.shown).join(", ") || NO_ADDRESS,
  };
}

/** The address I have written to under this name, or null when there is none or more than one. */
async function findAddress(calls: GmailCalls, name: string): Promise<string | null> {
  const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const wanted = words(name);
  if (!wanted.length || name.startsWith("[")) return null;
  const found = new Set<string>();
  const search = async (query: string) => {
    // shortcut: looks at the 10 newest matches per search, raise it if a second person with the same name is missed
    const messages = await Promise.all((await calls.sentIds(query, 10)).map((id) => calls.recipients(id)));
    for (const header of messages.flatMap((message) => [readHeader(message, "to"), readHeader(message, "cc")])) {
      for (const person of knownPeople(header)) {
        const known = words(`${person.name} ${person.address.split("@")[0]}`);
        if (wanted.every((word) => known.includes(word))) found.add(person.address.toLowerCase());
      }
    }
  };
  const query = `to:(${wanted.join(" ")})`;
  await search(query);
  if (found.size === 1) await search(`${query} -to:${[...found][0]}`); // is there anyone else with this name?
  return found.size === 1 ? [...found][0]! : null;
}
