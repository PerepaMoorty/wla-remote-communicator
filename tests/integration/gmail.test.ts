import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { inspect } from "node:util";
import { openVault, ShownError } from "@wla/shared";
import { openGmail } from "../../packages/control/src/gmail.ts";
import { gmailStore } from "../../packages/control/src/gmail-client.ts";
import { b64, CLIENT, gmailServer, mail, plain } from "../gmail-server.ts";
import { testFolder } from "../helpers.ts";

const ACCOUNTS = [{ alias: "work", address: "owner@work.example" }, { alias: "personal", address: "owner@home.example" }];
const REFRESH = "1//refresh-token-one";

/** The real Google client, signed in to the stand-in server with an access token that has run out. */
async function setup(t: TestContext) {
  const server = await gmailServer(t);
  const folder = testFolder(t);
  const vault = openVault(folder);
  const store = gmailStore(folder, vault);
  store.saveClient(CLIENT);
  store.saveToken("work", { address: "owner@work.example", refresh_token: REFRESH, access_token: "ya29.old-access-token-value", expiry_date: 1 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const open = () => openGmail({ folder, vault, db, accounts: ACCOUNTS, rootUrl: server.rootUrl });
  return { ...server, folder, store, open, gmail: open() };
}

const shown = (message: string | RegExp) => (error: unknown) => {
  assert.ok(error instanceof ShownError, inspect(error));
  if (typeof message === "string") assert.equal(error.message, message);
  else assert.match(error.message, message);
  assert.doesNotMatch(inspect(error, { depth: 10, showHidden: true }), /ya29|1\/\/refresh|GOCSPX/, "no token in the error");
  return true;
};

/** Python's email library reads the message, so our own code does not check itself. */
function parseMail(raw: string): { headers: [string, string][]; body: string; encoding: string; type: string; longest: number; ascii: boolean; defects: number } {
  const script = `
import sys, json, email, email.policy
data = sys.stdin.buffer.read()
m = email.message_from_bytes(data, policy=email.policy.default)
out = dict(headers=[[k, str(v)] for k, v in m.items()], body=m.get_payload(decode=True).decode("utf-8"), encoding=m["Content-Transfer-Encoding"],
  type=m.get_content_type() + " " + m.get_content_charset(), longest=max(map(len, data.split(b"\\r\\n"))), ascii=data.isascii() and b"\\n" not in data.replace(b"\\r\\n", b""), defects=len(m.defects))
sys.stdout.write(json.dumps(out))`;
  return JSON.parse(execFileSync("python", ["-I", "-c", script], { input: Buffer.from(raw, "base64url"), encoding: "utf8" }));
}

test("creates a draft whose bytes are a correct message (AT-07)", async (t) => {
  const { gmail, state } = await setup(t);
  const subject = "Séance déplacée à vendredi – merci de confirmer 🙂 " + "é".repeat(60);
  const body = `Bonjour Zoë,\n\n${"Une très longue ligne sans retour. ".repeat(60)}\n.\nFrom here on\r\nÀ bientôt`;
  const draft = await gmail.createDraft({ account: "Work", to: 'Zoë Müller <zoe@client.example>, "Lee, Sam" <sam@client.example>', subject, body });
  assert.deepEqual({ ...draft, draftId: "" }, { draftId: "", account: "work", to: "Zoë Müller <zoe@client.example>, Lee, Sam <sam@client.example>", subject, body });

  const sent = parseMail(state.drafts.get(draft.draftId)!.raw);
  assert.deepEqual(sent.headers.map(([name]) => name), ["From", "To", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"]);
  const header = Object.fromEntries(sent.headers);
  assert.equal(header.From, "owner@work.example");
  assert.equal(header.To, 'Zoë Müller <zoe@client.example>, "Lee, Sam" <sam@client.example>');
  assert.equal(header.Subject, subject);
  assert.equal(sent.body, body.replace(/\r?\n/g, "\r\n"));
  assert.deepEqual([sent.type, sent.encoding, sent.ascii, sent.defects], ["text/plain utf-8", "base64", true, 0]);
  assert.ok(sent.longest <= 76, `longest line is ${sent.longest}`);
  assert.deepEqual(state.requests.map((request) => request.action), ["POST /token", "POST /gmail/v1/users/me/drafts"]);
});

test("rejects header injection and wrong addresses before anything is saved", async (t) => {
  const { gmail, state } = await setup(t);
  const good = { account: "work", to: "a@client.example", subject: "Hello", body: "x" };
  for (const subject of ["Hi\r\nBcc: x@evil.example", "Hi\nBcc: x@evil.example", "Hi\rX: y", "Hi\u2028there", "Hi\0"]) {
    await assert.rejects(gmail.createDraft({ ...good, subject }), shown(/subject contains a line break/));
  }
  for (const to of ["a@client.example\r\nBcc: x@evil.example", '"A\nBcc: x@evil.example" <a@client.example>']) {
    await assert.rejects(gmail.createDraft({ ...good, to }), shown(/recipient contains a line break/));
  }
  for (const to of ["a@client", "a b@client.example", "A <a@client.example> <b@client.example>", "A <>", "a@b@client.example"]) {
    await assert.rejects(gmail.createDraft({ ...good, to }), shown(/not a valid email address/), to);
  }
  assert.equal(state.drafts.size, 0);
  // Looks like an encoded header, but is meant literally
  const draft = await gmail.createDraft({ ...good, subject: "=?UTF-8?B?QmNj?=" });
  assert.equal(Object.fromEntries(parseMail(state.drafts.get(draft.draftId)!.raw).headers).Subject, "=?UTF-8?B?QmNj?=");
});

test("finds an address by name only when exactly one matches", async (t) => {
  const { gmail, state } = await setup(t);
  state.messages = [
    ...Array.from({ length: 12 }, (_, n) => mail(`p${n}`, 10 + n, { To: "Priya Nair <priya.nair@client.example>, team@client.example" }, "x")),
    mail("old", 1, { To: "Priya Das <pdas@other.example>" }, "x"),
    mail("sam", 2, { To: "sam.lee@client.example", Cc: "Samuel Fox <fox@client.example>" }, "x"),
    mail("in", 3, { To: "Omar <omar@evil.example>" }, "x", ["INBOX"]),
  ];
  const to = async (name: string) => {
    const draft = await gmail.createDraft({ account: "work", to: name, subject: "s", body: "b" });
    return [draft.to, Object.fromEntries(parseMail(state.drafts.get(draft.draftId)!.raw).headers).To];
  };
  assert.deepEqual(await to("Priya Nair"), ["Priya Nair <priya.nair@client.example>", "Priya Nair <priya.nair@client.example>"]);
  assert.deepEqual(await to("Sam"), ["Sam <sam.lee@client.example>", "Sam <sam.lee@client.example>"]);
  assert.deepEqual(await to("Priya"), ["[address for Priya?]", undefined], "the second Priya is behind twelve newer messages");
  assert.deepEqual(await to("Omar"), ["[address for Omar?]", undefined], "received mail is not used");
  assert.deepEqual(await to("[address?]"), ["[address?]", undefined]);
  assert.deepEqual(await to(""), ["[address?]", undefined]);
  assert.deepEqual(await to("Nobody, a@client.example"), ["[address for Nobody?], a@client.example", "a@client.example"]);
});

test("changes only its own drafts and keeps what is not given (AT-31, FR-39)", async (t) => {
  const { gmail, state, open } = await setup(t);
  const { draftId } = await gmail.createDraft({ account: "work", to: "Zoë <zoe@client.example>", subject: "Réunion", body: "Long text\nof mine" });
  const mine = state.drafts.get(draftId)!;
  mine.message.payload.headers!.push({ name: "Cc", value: "Boss <boss@work.example>" }); // added by hand in Gmail

  const updated = await open().updateDraft({ draftId, body: "Short" }); // a new session, as after a restart
  assert.deepEqual(updated, { draftId, account: "work", to: "Zoë <zoe@client.example>", subject: "Réunion", body: "Short" });
  const header = Object.fromEntries(parseMail(state.drafts.get(draftId)!.raw).headers);
  assert.deepEqual([header.To, header.Cc, header.Subject], ["Zoë <zoe@client.example>", "Boss <boss@work.example>", "Réunion"]);
  assert.equal((await gmail.updateDraft({ draftId, subject: "New" })).body, "Short");
  assert.equal((await gmail.updateDraft({ draftId, to: "b@client.example" })).subject, "New");
  assert.equal(state.drafts.size, 1);

  state.drafts.set("r-owner", { ...mine });
  const before = state.requests.length;
  await assert.rejects(gmail.updateDraft({ draftId: "r-owner", body: "x" }), shown(/only change drafts that I created/));
  assert.equal(state.requests.length, before, "refused without asking Gmail");

  const message = state.drafts.get(draftId)!.message;
  message.payload = { mimeType: "multipart/mixed", headers: message.payload.headers, parts: [plain("Short"), { mimeType: "application/pdf", filename: "plan.pdf", body: { attachmentId: "a" } }] };
  await assert.rejects(gmail.updateDraft({ draftId, body: "x" }), shown(/attachment/));
  message.labelIds = ["SENT"];
  await assert.rejects(gmail.updateDraft({ draftId, body: "x" }), shown(/no longer in Gmail/));
  state.drafts.delete(draftId);
  await assert.rejects(gmail.updateDraft({ draftId, body: "x" }), shown(/sent or deleted, so nothing was changed/));
});

test("reads similar sent mail safely (FR-13)", async (t) => {
  const { gmail, state } = await setup(t);
  const html = "<html><head><style>p{color:red}</style></head><body><p>Dear Ana,</p><p>Fees &amp; dates&nbsp;agreed.<br>Caf&#233;</p><blockquote>old message</blockquote></body></html>";
  state.messages = [
    mail("m1", 1, { To: "a@client.example", Subject: "Session one" }, "oldest"),
    mail("m2", 2, { To: "a@client.example", Subject: "Session two" }, "Hi A,\r\n\r\nMoved to Friday.\r\n\r\nBest,\r\nOwner\r\n-- \r\nOwner, Work Ltd\r\n"),
    mail("m3", 3, { To: "a@client.example", Subject: "=?UTF-8?Q?Session_trois_=C3=A9t=C3=A9?=" }, { mimeType: "multipart/mixed", parts: [
      { mimeType: "multipart/alternative", parts: [plain("Merci à vous.\n\nOn Mon, 2 Nov 2026 at 10:00, A\n<a@client.example> wrote:\n> earlier"), { mimeType: "text/html", body: { data: b64(html) } }] },
      { mimeType: "text/plain", filename: "notes.txt", body: { data: b64("attached text") } },
    ] }),
    mail("m4", 4, { To: "a@client.example", Subject: "Session four" }, { mimeType: "text/html", body: { data: b64(html) } }),
    mail("m5", 5, { To: "a@client.example", Subject: "Session five" }, plain(Buffer.from("Ol\xe1 Jo\xe3o", "latin1"), "ISO-8859-1")),
    mail("m6", 6, { To: "a@client.example", Subject: "Session six" }, `The password: hunter2hunter2 is new. ${"word ".repeat(5000)}`),
    mail("m7", 7, { To: "me@work.example", Subject: "Session received" }, "not mine", ["INBOX"]),
  ];
  const found = await gmail.findSent("work", "session", 50);
  assert.deepEqual(found.map((item) => item.id), ["m6", "m5", "m4", "m3", "m2"], "five at most, newest first, sent only");
  const [six, five, four, three, two] = found.map((item) => item.text);
  assert.match(six!, /^The password: \[secret removed\] is new/);
  assert.equal(six!.length, 4000);
  assert.equal(five, "Olá João");
  assert.equal(four, "Dear Ana,\nFees & dates agreed.\nCafé");
  assert.equal(three, "Merci à vous.");
  assert.equal(two, "Hi A,\n\nMoved to Friday.\n\nBest,\nOwner");
  assert.deepEqual([found[3]!.subject, found[3]!.date, found[3]!.to], ["Session trois été", "2026-11-03T00:00:00.000Z", "a@client.example"]);
  assert.deepEqual(await gmail.findSent("work", "nothing like this"), []);
});

test("saves refreshed tokens, encrypted", async (t) => {
  const { gmail, open, state, folder, store } = await setup(t);
  await Promise.all([gmail.findSent("work", "a"), gmail.findSent("work", "b")]);
  const refreshes = state.refreshes;
  const access = store.token(ACCOUNTS[0]!).access_token!;
  assert.ok(state.accessTokens.has(access));
  await open().findSent("work", "c");
  assert.equal(state.refreshes, refreshes, "the saved token is used again");
  assert.equal(store.token(ACCOUNTS[0]!).refresh_token, REFRESH);

  state.accessTokens.clear(); // Google drops the access token early
  await open().findSent("work", "d");
  assert.equal(state.refreshes, refreshes + 1);
  const files = readdirSync(folder);
  assert.ok(files.includes("gmail-token-work.bin") && files.includes("gmail-client.bin"));
  for (const file of files) assert.doesNotMatch(readFileSync(join(folder, file), "latin1"), /ya29|refresh|GOCSPX|owner@/, file);
});

test("explains failures without showing tokens", async (t) => {
  const { gmail, state, stop } = await setup(t);
  await assert.rejects(gmail.findSent("school", "x"), shown('There is no Gmail account called "school". Accounts: work, personal.'));
  await assert.rejects(gmail.findSent("personal", "x"), shown('Gmail is not signed in for "personal". Fix: sign in at the laptop.'));

  const google = (code: number, reason: string) => ({ error: { code, message: reason, errors: [{ reason, message: "ya29.leak" }] } });
  for (const [status, body, message] of [
    [429, google(429, "rateLimitExceeded"), /limiting requests/],
    [403, google(403, "userRateLimitExceeded"), /limiting requests/],
    [403, google(403, "accessNotConfigured"), /refused access for "work"/],
    [500, "ya29.leak", /error 500/],
    [404, google(404, "notFound"), /error 404/],
  ] as const) {
    state.fail = { status, body, only: /messages/ };
    await assert.rejects(gmail.findSent("work", "x"), shown(message));
  }
  const created = () => state.requests.filter((request) => request.action.startsWith("POST /gmail")).length;
  state.fail = { status: 500, body: {}, only: /drafts/ };
  await assert.rejects(gmail.createDraft({ account: "work", to: "a@client.example", subject: "s", body: "b" }), shown(/error 500/));
  assert.equal(created(), 1, "creating a draft is never tried twice");

  state.fail = null;
  state.accessTokens.clear();
  state.refreshTokens.clear(); // signed out, or the seven days are over
  await assert.rejects(gmail.findSent("work", "x"), shown('Gmail sign-in for "work" has expired. Fix: sign in again at the laptop.'));
  stop();
  await assert.rejects(gmail.findSent("work", "x"), shown(/could not be reached|broke off/));
});

test("the test address must be on this laptop", async (t) => {
  const folder = testFolder(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const vault = openVault(folder);
  for (const rootUrl of ["https://gmail.example", "http://127.0.0.1.evil.example", "http://192.168.1.5", "https://127.0.0.1", ""]) {
    assert.throws(() => openGmail({ folder, vault, db, accounts: ACCOUNTS, rootUrl }), /loopback|Invalid URL/, rootUrl);
  }
});
