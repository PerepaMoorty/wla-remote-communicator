import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export const CLIENT = { id: "test-client.apps.example", secret: "GOCSPX-test-client-secret-value" };
const SCOPES = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose";

type Part = { mimeType: string; filename?: string; headers?: { name: string; value: string }[]; body?: { data?: string; attachmentId?: string }; parts?: Part[] };
export type Stored = { id: string; threadId?: string; labelIds: string[]; internalDate: string; payload: Part };

export const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64url");
export const plain = (text: string | Buffer, charset = "UTF-8"): Part =>
  ({ mimeType: "text/plain", filename: "", headers: [{ name: "Content-Type", value: `text/plain; charset="${charset}"` }], body: { data: b64(text) } });

/** A message as Gmail's API returns it. `day` sets the order. */
export function mail(id: string, day: number, headers: Record<string, string>, body: string | Part, labelIds = ["SENT"]): Stored {
  const payload = typeof body === "string" ? plain(body) : body;
  const all = Object.entries(headers).map(([name, value]) => ({ name, value }));
  return { id, labelIds, internalDate: String(Date.UTC(2026, 10, day)), payload: { ...payload, headers: [...all, ...(payload.headers ?? [])] } };
}

/** Behaves like Gmail and Google's sign-in on a local port, and keeps every request it received. */
export async function gmailServer(t: Pick<TestContext, "after">) {
  const state = {
    address: "owner@work.example",
    scope: SCOPES,
    messages: [] as Stored[],
    drafts: new Map<string, { message: Stored; raw: string }>(),
    requests: [] as { action: string; query: URLSearchParams; body: string }[],
    accessTokens: new Set<string>(),
    refreshTokens: new Set(["1//refresh-token-one"]),
    fail: null as null | { status: number; body: unknown; only: RegExp },
    refreshes: 0,
    challenges: new Map<string, { challenge: string; redirect: string }>(),
  };

  function readRaw(raw: string): Part {
    const text = Buffer.from(raw, "base64url").toString("latin1");
    const split = text.indexOf("\r\n\r\n");
    const headers = text.slice(0, split).replace(/\r\n[ \t]/g, " ").split("\r\n").map((line) => ({ name: line.slice(0, line.indexOf(":")), value: line.slice(line.indexOf(":") + 2) }));
    return { mimeType: "text/plain", filename: "", headers, body: { data: b64(Buffer.from(text.slice(split + 4), "base64")) } };
  }

  function search(q: string, labels: string[]): Stored[] {
    return state.messages
      .filter((message) => labels.every((label) => message.labelIds.includes(label)))
      .filter((message) => {
        const people = (message.payload.headers ?? []).filter((h) => /^(to|cc)$/i.test(h.name)).map((h) => h.value).join(" ").toLowerCase();
        const without = /-to:(\S+)/.exec(q)?.[1];
        const to = /(?<!-)to:\(([^)]*)\)/.exec(q)?.[1];
        if (without && people.includes(without)) return false;
        if (to) return to.split(" ").every((word) => people.includes(word));
        // Like Gmail: every word must appear somewhere, and to: and subject: look in that header
        const header = (name: string) => (message.payload.headers ?? []).filter((h) => h.name.toLowerCase() === name).map((h) => h.value).join(" ").toLowerCase();
        const all = `${JSON.stringify(message.payload.headers)} ${Buffer.from(message.payload.body?.data ?? "", "base64url").toString("utf8")}`.toLowerCase();
        return (q.toLowerCase().match(/(?:\w+:)?(?:"[^"]*"|\S+)/g) ?? []).every((term) => {
          const [, field, words] = /^(?:(to|subject|in|from):)?"?([^"]*)"?$/.exec(term) ?? [null, "", term];
          return field === "to" ? people.includes(words!) : field === "subject" ? header("subject").includes(words!) : field ? true : all.includes(words!);
        });
      })
      .sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
  }

  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url!, "http://127.0.0.1");
    const action = `${request.method} ${url.pathname}`;
    const reply = (status: number, value: unknown) => response.writeHead(status, { "Content-Type": "application/json; charset=UTF-8" }).end(JSON.stringify(value));
    const notFound = () => reply(404, { error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } });

    if (url.pathname === "/o/oauth2/v2/auth") { // the page where the owner agrees
      const code = randomUUID();
      state.challenges.set(code, { challenge: url.searchParams.get("code_challenge")!, redirect: url.searchParams.get("redirect_uri")! });
      return void response.writeHead(302, { Location: `${url.searchParams.get("redirect_uri")}/?state=${url.searchParams.get("state")}&code=${code}` }).end();
    }
    state.requests.push({ action, query: url.searchParams, body });
    if (state.fail?.only.test(action)) return reply(state.fail.status, state.fail.body);

    if (action === "POST /token") {
      const form = new URLSearchParams(body);
      if (form.get("client_id") !== CLIENT.id || form.get("client_secret") !== CLIENT.secret) return reply(401, { error: "invalid_client" });
      const access = `ya29.access-${randomUUID()}`;
      if (form.get("grant_type") === "authorization_code") {
        const asked = state.challenges.get(form.get("code")!);
        const verified = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!asked || asked.challenge !== verified || asked.redirect !== form.get("redirect_uri")) return reply(400, { error: "invalid_grant" });
        state.accessTokens.add(access);
        return reply(200, { access_token: access, refresh_token: "1//refresh-token-one", expires_in: 3599, scope: state.scope, token_type: "Bearer" });
      }
      if (!state.refreshTokens.has(form.get("refresh_token")!)) return reply(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      state.refreshes++;
      state.accessTokens.add(access);
      return reply(200, { access_token: access, expires_in: 3599, scope: state.scope, token_type: "Bearer" });
    }

    if (!state.accessTokens.has(request.headers.authorization?.replace("Bearer ", "") ?? "")) {
      return reply(401, { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } });
    }
    const [, kind, id] = /^\/gmail\/v1\/users\/me\/(\w+)(?:\/([\w-]+))?$/.exec(url.pathname) ?? [];
    if (action === "GET /gmail/v1/users/me/profile") return reply(200, { emailAddress: state.address });
    if (request.method === "GET" && kind === "messages" && !id) {
      const found = search(url.searchParams.get("q") ?? "", url.searchParams.getAll("labelIds")).slice(0, Number(url.searchParams.get("maxResults")));
      return reply(200, found.length ? { messages: found.map((message) => ({ id: message.id })) } : { resultSizeEstimate: 0 });
    }
    if (request.method === "GET" && kind === "messages") {
      const message = state.messages.find((item) => item.id === id);
      return message ? reply(200, message) : notFound();
    }
    if (kind === "drafts" && (request.method === "POST" && !id || request.method === "PUT" && state.drafts.has(id!))) {
      const { raw, threadId } = JSON.parse(body).message;
      const draftId = id ?? `r-${state.drafts.size + 1}00${Date.now()}`;
      const message = { id: randomUUID(), threadId: threadId ?? "thread-1", labelIds: ["DRAFT"], internalDate: String(Date.now()), payload: readRaw(raw) };
      state.drafts.set(draftId, { message, raw });
      return reply(200, { id: draftId, message: { id: message.id, threadId: message.threadId, labelIds: message.labelIds } });
    }
    if (request.method === "GET" && kind === "drafts" && state.drafts.has(id!)) return reply(200, { id, message: state.drafts.get(id!)!.message });
    return notFound();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stop = () => { server.closeAllConnections(); server.close(); };
  t.after(stop);
  return { state, stop, rootUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
