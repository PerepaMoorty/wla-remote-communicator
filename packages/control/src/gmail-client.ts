import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auth, gmail, type gmail_v1 } from "@googleapis/gmail";
import { ShownError, type Config, type Vault } from "@wla/shared";

// The only file that touches Google's client. Google has no "drafts only" permission, so this file is what
// guarantees that nothing is sent or deleted: every request must match ALLOWED, whoever makes it.

export const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"];

const ALLOWED = [
  /^POST \/token$/,
  /^GET \/gmail\/v1\/users\/me\/profile$/,
  /^GET \/gmail\/v1\/users\/me\/messages(\/[\w-]+)?$/,
  /^POST \/gmail\/v1\/users\/me\/drafts$/,
  /^(GET|PUT) \/gmail\/v1\/users\/me\/drafts\/(?!send$)[\w-]+$/,
];

export type Account = Config["gmailAccounts"][number];
export type OAuthClient = { id: string; secret: string };
export type Token = { address: string; refresh_token: string; access_token?: string | null; expiry_date?: number | null };
type Auth = InstanceType<typeof auth.OAuth2>;

/** The encrypted files for the OAuth client and each account's sign-in. */
export function gmailStore(folder: string, vault: Vault) {
  const read = (name: string) => JSON.parse(vault.decrypt(readFileSync(join(folder, name))).toString("utf8"));
  const write = (name: string, value: unknown) => {
    mkdirSync(folder, { recursive: true });
    const file = join(folder, name);
    writeFileSync(`${file}.new`, vault.encrypt(JSON.stringify(value)));
    renameSync(`${file}.new`, file); // a crash halfway cannot damage the old sign-in
  };
  const ownClient = (alias: string) => `gmail-client-${alias}.bin`;
  const tokenFile = (alias: string) => `gmail-token-${alias}.bin`;

  return {
    /** An account's own client if it has one, otherwise the shared one. */
    client(alias: string): OAuthClient {
      const name = [ownClient(alias), "gmail-client.bin"].find((file) => existsSync(join(folder, file)));
      if (!name) throw new ShownError("The Google client file has not been imported. Fix: follow docs/gmail-setup.md at the laptop.");
      return read(name);
    },
    saveClient: (client: OAuthClient, alias?: string) => write(alias ? ownClient(alias) : "gmail-client.bin", client),
    token(account: Account): Token {
      let token: Token | null = null;
      try {
        token = read(tokenFile(account.alias));
      } catch {} // missing or damaged: signing in again fixes both
      // The address differs when the configuration was changed after signing in
      if (token?.address !== account.address.toLowerCase()) {
        throw new ShownError(`Gmail is not signed in for "${account.alias}". Fix: sign in at the laptop.`);
      }
      return token;
    },
    saveToken: (alias: string, token: Token) => write(tokenFile(alias), token),
  };
}

export function checkRoot(rootUrl: string): string {
  const url = new URL(rootUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("rootUrl must be a loopback address");
  return url.origin;
}

/** Google's sign-in client, limited to the requests in ALLOWED. `rootUrl` is for tests only. */
export function guardedAuth(client: OAuthClient, rootUrl?: string, redirectUri?: string): Auth {
  const root = rootUrl === undefined ? undefined : checkRoot(rootUrl);
  const tokenUrl = root ? `${root}/token` : "https://oauth2.googleapis.com/token";
  const google = new auth.OAuth2({
    clientId: client.id,
    clientSecret: client.secret,
    redirectUri,
    endpoints: { oauth2TokenUrl: tokenUrl, ...(root && { oauth2AuthBaseUrl: `${root}/o/oauth2/v2/auth` }) },
    forceRefreshOnFailure: true,
    useAuthRequestParameters: false, // this library's debug log would print tokens
    transporterOptions: { timeout: 30_000, redirect: "error" }, // a redirect would leave the checked address
  });
  google.transporter.interceptors.request.add({
    resolved: async (request) => {
      const { origin, pathname } = request.url;
      const expected = root ?? (pathname === "/token" ? "https://oauth2.googleapis.com" : "https://gmail.googleapis.com");
      const action = `${(request.method ?? "GET").toUpperCase()} ${pathname}`;
      if (origin !== expected || !ALLOWED.some((rule) => rule.test(action))) throw new ShownError(`Blocked a Gmail request that is not allowed: ${action}`);
      return request;
    },
  });
  return google;
}

/** The few Gmail calls this project uses. Google's full client never leaves this function. */
export function gmailCalls(google: Auth, rootUrl?: string) {
  const { users } = gmail({ version: "v1", auth: google, ...(rootUrl && { rootUrl: checkRoot(rootUrl) }) });
  const userId = "me";
  return {
    address: async () => (await users.getProfile({ userId })).data.emailAddress ?? "",
    /** Newest first. The SENT label limits it to sent mail whatever the query says. */
    sentIds: async (q: string, maxResults: number) =>
      ((await users.messages.list({ userId, q, maxResults, labelIds: ["SENT"] })).data.messages ?? []).map((message) => message.id!),
    message: async (id: string) => (await users.messages.get({ userId, id, format: "full" })).data,
    recipients: async (id: string) => (await users.messages.get({ userId, id, format: "metadata", metadataHeaders: ["To", "Cc"] })).data,
    draft: async (id: string) => (await users.drafts.get({ userId, id, format: "full" })).data,
    createDraft: async (message: gmail_v1.Schema$Message) => (await users.drafts.create({ userId, requestBody: { message } })).data,
    updateDraft: async (id: string, message: gmail_v1.Schema$Message) => (await users.drafts.update({ userId, id, requestBody: { message } })).data,
  };
}

export type GmailCalls = ReturnType<typeof gmailCalls>;

/** Turns a failure into a short message. Google's own error is dropped, because it carries the request and its tokens. */
export function explain(alias: string, error: any): ShownError {
  if (error instanceof ShownError) return error;
  const status = error?.response?.status;
  const reason = JSON.stringify(error?.response?.data ?? "");
  if (reason.includes("invalid_client") || reason.includes("unauthorized_client")) return new ShownError("Google does not accept the client file. Fix: import it again at the laptop.");
  if (reason.includes("invalid_grant") || status === 401) return new ShownError(`Gmail sign-in for "${alias}" has expired. Fix: sign in again at the laptop.`);
  if (status === 429 || /rateLimitExceeded|quotaExceeded/i.test(reason)) return new ShownError("Gmail is limiting requests at the moment. Try again in a few minutes.");
  if (status === 403) return new ShownError(`Gmail refused access for "${alias}". Fix: check that the Gmail API is switched on, then sign in again at the laptop.`);
  if (status) return new ShownError(`Gmail could not complete the request (error ${Number(status)}).`);
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(error?.code)) return new ShownError("Gmail could not be reached. Check the laptop's internet connection.");
  if (error?.config) return new ShownError("The connection to Gmail broke off. Check the Drafts folder before asking again.");
  return new ShownError(`The Gmail step for "${alias}" failed.`);
}
