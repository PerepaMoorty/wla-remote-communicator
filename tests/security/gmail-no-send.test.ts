import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { gmail as googleClient } from "@googleapis/gmail";
import * as gmailModule from "../../packages/control/src/gmail.ts";
import { gmailCalls, guardedAuth, SCOPES } from "../../packages/control/src/gmail-client.ts";
import { CLIENT, gmailServer } from "../gmail-server.ts";

// SR-06: nothing in this project can send, delete, forward or relabel email

const PACKAGES = join(import.meta.dirname, "..", "..", "packages");
const USED = ["drafts.create", "drafts.get", "drafts.update", "getProfile", "messages.get", "messages.list"];

/** What is wrong with one source file, or [] when nothing is. */
function problems(name: string, text: string): string[] {
  const found: string[] = [];
  const google = text.match(/["'`](googleapis|google-auth-library|@googleapis\/gmail)["'`/]|gmail\.googleapis\.com|gmail\/v1/g);
  // gmail-mime.ts imports types only, which vanish when the program runs
  const typeOnly = !/gmail\.googleapis\.com|gmail\/v1/.test(text) && !/^import (?!type )[^;]*googleapis|import\(|require\(/m.test(text);
  if (google && name !== "gmail-client.ts" && !typeOnly) found.push("reaches Gmail outside gmail-client.ts");
  if (/nodemailer|\bsmtps?:|smtp\.|smtplib|Send-MailMessage|Net\.Mail|Outlook\.Application/i.test(text)) found.push("has another way to send email");
  if (/auth\/gmail\.(?!readonly|compose)|mail\.google\.com/.test(text)) found.push("asks for a wider permission");
  if (/gmail|google/i.test(text)) {
    const calls = text.match(/\b(drafts|messages|threads|labels|settings|users)\s*(\?\.|\.|\[\s*["'`])\s*(send|delete|trash|untrash|batch\w+|modify|insert|import|forward\w*|patch|watch|stop)\b|(drafts|messages)\/(send|\w+\/(trash|modify))/g);
    if (calls) found.push(`calls ${calls.join(", ")}`);
  }
  return found;
}

test("the source has no way to send, delete or relabel email", () => {
  const files = readdirSync(PACKAGES, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|js|mjs|cjs|py|ps1)$/.test(entry.name) && !entry.parentPath.includes("node_modules"))
    .map((entry) => join(entry.parentPath, entry.name));
  assert.ok(files.some((file) => file.endsWith("gmail-client.ts")), "the scan sees the Gmail code");
  for (const file of files) assert.deepEqual(problems(basename(file), readFileSync(file, "utf8")), [], file);

  const client = readFileSync(join(PACKAGES, "control", "src", "gmail-client.ts"), "utf8");
  const calls = [...client.matchAll(/\busers\s*\.\s*([\w.]+)\s*\(/g)].map((match) => match[1]!);
  assert.deepEqual([...new Set(calls)].sort(), USED);
  assert.equal(client.match(/\busers\b(?!\/|\\)/g)!.length, calls.length + 1, "every other mention of `users` would need a look");
  assert.deepEqual(SCOPES.map((scope) => scope.split("/").pop()), ["gmail.readonly", "gmail.compose"]);
});

test("the scan notices what it is meant to find", () => {
  for (const bad of [
    'import { gmail } from "@googleapis/gmail";', 'const g = await import("@googleapis/gmail");', 'fetch("https://gmail.googleapis.com/x")',
    "gmail.users.drafts.send({})", "google.users.messages['trash']({})", "gmail.users.messages.batchDelete()", "gmail.users.settings.forwardingAddresses",
    "import nodemailer", "import smtplib", "https://www.googleapis.com/auth/gmail.modify", "https://mail.google.com/",
  ]) assert.notDeepEqual(problems("other.ts", bad), [], bad);
  assert.deepEqual(problems("other.ts", 'import type { gmail_v1 } from "@googleapis/gmail";'), []);
});

test("Google's own client can only make the allowed requests", async (t) => {
  const { state, rootUrl } = await gmailServer(t);
  state.accessTokens.add("live");
  const auth = guardedAuth(CLIENT, rootUrl);
  auth.setCredentials({ access_token: "live", expiry_date: Date.now() + 3_600_000 });
  const client = googleClient({ version: "v1", auth, rootUrl });

  // Try every method of every part of Google's client
  const params: Record<string, unknown> = { userId: "me", id: "x1" };
  for (const name of ["name", "startHistoryId", "messageId", "keyPairId", "cseEmailAddress", "delegateEmail", "forwardingEmail", "sendAsEmail"]) params[name] = "1";
  const refused: string[] = [];
  async function tryAll(resource: any, path: string): Promise<void> {
    for (const method of Object.getOwnPropertyNames(Object.getPrototypeOf(resource)).filter((key) => key !== "constructor")) {
      const requestBody = /^(get|list)/.test(method) ? undefined : { id: "x1", message: { raw: "" } };
      await resource[method]({ ...params, ...(requestBody && { requestBody }) }).catch((error: Error) => {
        if (/Blocked a Gmail request/.test(error.message)) refused.push(path + method);
      });
    }
    for (const [key, child] of Object.entries(resource)) if (key !== "context") await tryAll(child, `${path}${key}.`);
  }
  await tryAll(client.users, "");
  for (const method of ["drafts.send", "drafts.delete", "messages.send", "messages.delete", "messages.trash", "messages.modify", "messages.batchDelete", "messages.batchModify", "messages.insert", "messages.import", "threads.trash", "threads.delete", "labels.create", "settings.filters.create", "settings.forwardingAddresses.create"]) {
    assert.ok(refused.includes(method), `${method} was not refused`);
  }
  assert.ok(refused.length > 60, `${refused.length} methods refused`);
  // A send with an upload, and requests made with the signed-in client directly
  await assert.rejects(client.users.messages.send({ userId: "me", media: { mimeType: "message/rfc822", body: "x" } }), /Blocked/);
  for (const [method, url] of [["POST", "/gmail/v1/users/me/drafts/send"], ["PUT", "/gmail/v1/users/me/drafts/send"], ["DELETE", "/gmail/v1/users/me/drafts/x1"], ["POST", "/gmail/v1/users/me/messages/send"], ["GET", "/gmail/v1/users/me/labels"], ["GET", "/gmail/v1/users/other/messages"], ["POST", "/gmail/v1/users/me/drafts/"], ["POST", "/gmail/v1/users/me/drafts/%73end"], ["POST", "/batch/gmail/v1"]] as const) {
    await assert.rejects(auth.request({ method, url: rootUrl + url }), /Blocked/, `${method} ${url}`);
  }
  await assert.rejects(auth.request({ url: "https://gmail.googleapis.com/gmail/v1/users/me/profile" }), /Blocked/);
  await assert.rejects(auth.revokeToken("live"), /Blocked/);

  const seen = [...new Set(state.requests.map((request) => request.action.replace("/gmail/v1/users/me", "")))].sort();
  assert.deepEqual(seen, ["GET /drafts/x1", "GET /messages", "GET /messages/x1", "GET /profile", "POST /drafts", "PUT /drafts/x1"]);
});

test("without a test address only Google's own addresses pass", async () => {
  const auth = guardedAuth(CLIENT);
  auth.setCredentials({ access_token: "live", expiry_date: Date.now() + 3_600_000 });
  for (const url of ["https://evil.example/gmail/v1/users/me/profile", "http://gmail.googleapis.com/gmail/v1/users/me/profile", "https://gmail.googleapis.com/token", "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send"]) {
    await assert.rejects(auth.request({ method: "POST", url }), /Blocked/, url);
  }
});

test("only the planned functions can be reached", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const vault = { encrypt: () => Buffer.alloc(0), decrypt: () => Buffer.alloc(0) };
  assert.deepEqual(Object.keys(gmailModule), ["openGmail"]);
  assert.deepEqual(Object.keys(gmailModule.openGmail({ folder: ".", vault, db, accounts: [] })), ["accounts", "findSent", "createDraft", "updateDraft"]);
  assert.deepEqual(Object.keys(gmailCalls(guardedAuth(CLIENT))).sort(), ["address", "createDraft", "draft", "message", "recipients", "sentIds", "updateDraft"]);
});
