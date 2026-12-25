import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openVault, ShownError } from "@wla/shared";
import { gmailStore } from "../../packages/control/src/gmail-client.ts";
import { importClient, signIn } from "../../packages/control/src/gmail-sign-in.ts";
import { CLIENT, gmailServer } from "../gmail-server.ts";
import { testFolder } from "../helpers.ts";

const account = { alias: "work", address: "Owner@work.example" };
const CLIENT_FILE = JSON.stringify({ installed: { client_id: CLIENT.id, client_secret: CLIENT.secret, redirect_uris: ["http://localhost"] } });

async function setup(t: TestContext) {
  const server = await gmailServer(t);
  const folder = testFolder(t);
  const vault = openVault(folder);
  const file = join(folder, "download.json");
  writeFileSync(file, CLIENT_FILE);
  importClient(folder, vault, file);
  const urls: URL[] = [];
  /** `browser` stands in for the owner: by default it opens the page and agrees. */
  const run = (browser: (url: URL) => Promise<unknown> = (url) => fetch(url)) =>
    signIn({ folder, vault, account, rootUrl: server.rootUrl, show: (text) => { urls.push(new URL(text)); void browser(urls.at(-1)!); } });
  return { ...server, folder, vault, file, urls, run, store: gmailStore(folder, vault) };
}

test("signs in with PKCE and saves the sign-in encrypted", async (t) => {
  const { run, urls, store, folder } = await setup(t);
  await run();
  const asked = urls[0]!.searchParams;
  assert.equal(asked.get("scope"), "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose");
  assert.equal(asked.get("code_challenge_method"), "S256");
  assert.equal(asked.get("access_type"), "offline");
  assert.match(asked.get("redirect_uri")!, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(!urls[0]!.href.includes(CLIENT.secret));
  assert.equal(store.token(account).refresh_token, "1//refresh-token-one");
  assert.doesNotMatch(readFileSync(join(folder, "gmail-token-work.bin"), "latin1"), /refresh|ya29/);
});

test("ignores answers that belong to another request", async (t) => {
  const { run, store } = await setup(t);
  await run(async (url) => {
    const back = url.searchParams.get("redirect_uri")!;
    for (const path of ["/?code=stolen", "/?code=stolen&state=wrong", "/?error=access_denied"]) assert.equal((await fetch(back + path)).status, 400);
    await fetch(url);
  });
  assert.ok(store.token(account));
});

test("saves nothing for the wrong account, a missing permission or a refusal", async (t) => {
  const { run, state, folder, urls } = await setup(t);
  state.address = "someone@else.example";
  await assert.rejects(run(), /different Google account/);
  state.address = "owner@work.example";
  state.scope = "https://www.googleapis.com/auth/gmail.compose";
  await assert.rejects(run(), /Both permissions are needed/);
  await assert.rejects(run((url) => fetch(`${url.searchParams.get("redirect_uri")}/?error=access_denied&state=${url.searchParams.get("state")}`)), /did not allow the sign-in/);
  assert.equal(urls.length, 3);
  assert.deepEqual(readdirSync(folder).filter((name) => name.includes("token")), []);
});

test("an account can have its own client, and a wrong client file is refused", async (t) => {
  const { folder, vault, file, store } = await setup(t);
  writeFileSync(file, JSON.stringify({ installed: { client_id: "own", client_secret: "own-secret" } }));
  importClient(folder, vault, file, "personal");
  assert.equal(store.client("personal").id, "own");
  assert.equal(store.client("work").id, CLIENT.id);
  writeFileSync(file, JSON.stringify({ web: { client_id: "a", client_secret: "b" } }));
  assert.throws(() => importClient(folder, vault, file), /Desktop app/);
  assert.throws(() => importClient(folder, vault, join(folder, "missing.json")), ShownError);
});

test("the command imports a client file and explains wrong use", (t) => {
  const root = testFolder(t);
  mkdirSync(join(root, "config"));
  writeFileSync(join(root, "config", "config.json"), JSON.stringify({ allowedRoots: [root], outputFolder: root, gmailAccounts: [{ alias: "work", address: "owner@work.example" }] }));
  const file = join(root, "download.json");
  writeFileSync(file, CLIENT_FILE);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "../../packages/control/src/gmail-sign-in.ts"), ...args], { encoding: "utf8", env: { ...process.env, WLA_DATA: root } });

  const imported = run("--client", file);
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, /saved, encrypted/);
  assert.doesNotMatch(imported.stdout, /GOCSPX/);
  assert.deepEqual(gmailStore(join(root, "control"), openVault(join(root, "control"))).client("work"), CLIENT);
  for (const [args, message] of [[[], /^Usage/], [["school"], /"school" is not in the configuration. Accounts: work\./]] as const) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});
