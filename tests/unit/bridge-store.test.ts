import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { Curve, proto } from "baileys";
import { openSession, clearSession } from "../../packages/bridge/src/session.ts";
import { openSpool } from "../../packages/bridge/src/spool.ts";
import { openStore } from "../../packages/bridge/src/store.ts";
import { testFolder } from "../helpers.ts";

const text = (id: string, words: string) => ({ message: { kind: "text" as const, id, sentAt: 1, text: words, marked: true, replyTo: null } });

test("the login survives a restart, holds nothing about others, and nothing on disk is readable", async (t) => {
  const folder = testFolder(t);
  const store = openStore(folder);
  const session = openSession(store);
  assert.equal(session.linked(), false);
  const preKey = Curve.generateKeyPair();
  const { creds, keys } = session.state;

  await keys.set({ session: { "15550001111.0": Buffer.from("too early") } });
  assert.deepEqual(await keys.get("session", ["15550001111.0"]), {}, "nothing about any account is saved before mine is known");

  Object.assign(creds, { me: { id: "15550001111:7@s.whatsapp.net", lid: "99887766:7@lid", name: "Test Owner" }, account: { details: Buffer.from("signed") } });
  session.saveCreds();
  await keys.set({
    "pre-key": { "5": preKey },
    session: { "99887766_1.0": Buffer.from("my phone"), "15552223333.0": Buffer.from("someone") },
    "lid-mapping": { "15550001111": "99887766", "99887766_reverse": "15550001111", "15552223333": "11112222", "11112222_reverse": "15552223333" },
    "device-list": { "15550001111": ["0", "7"], "15552223333": ["0"] },
    "sender-key": { "15550001111-1@g.us::15550001111::0": Buffer.from("group") },
    "app-state-sync-key": { AAAA: proto.Message.AppStateSyncKeyData.create({ keyData: Buffer.from("opens my contact list") }) },
  });
  store.db.close();

  const files = readdirSync(folder).map((name) => readFileSync(join(folder, name)).toString("latin1")).join("\n");
  for (const secret of ["15550001111", "99887766", "15552223333", "Test Owner", "my phone", "noiseKey", "pre-key", "lid-mapping",
    Buffer.from(preKey.private).toString("latin1"), Buffer.from(preKey.private).toString("base64"), Buffer.from(creds.noiseKey.private).toString("base64")]) {
    assert.ok(!files.includes(secret), `readable on disk: ${secret.slice(0, 12)}`);
  }

  const again = openStore(folder);
  const reopened = openSession(again);
  assert.equal(reopened.linked(), true);
  assert.deepEqual(reopened.state.creds.me, creds.me);
  assert.deepEqual(Buffer.from(reopened.state.creds.noiseKey.private), Buffer.from(creds.noiseKey.private));
  const get = reopened.state.keys.get;
  assert.deepEqual(Buffer.from((await get("pre-key", ["5"]))["5"]!.private), Buffer.from(preKey.private));
  assert.deepEqual(Object.keys(await get("session", ["99887766_1.0", "15552223333.0"])), ["99887766_1.0"]);
  assert.deepEqual(await get("lid-mapping", ["15550001111", "99887766_reverse", "15552223333", "11112222_reverse"]), { "15550001111": "99887766", "99887766_reverse": "15550001111" });
  assert.deepEqual(await get("device-list", ["15550001111", "15552223333"]), { "15550001111": ["0", "7"] });
  assert.deepEqual(await get("sender-key", ["15550001111-1@g.us::15550001111::0"]), {});
  assert.deepEqual(await get("app-state-sync-key", ["AAAA"]), {});

  await reopened.state.keys.set({ "pre-key": { "5": null } });
  assert.deepEqual(await get("pre-key", ["5"]), {});
  clearSession(again);
  assert.equal(openSession(again).linked(), false);
  again.db.close();
});

test("two programs cannot use the session at the same time", (t) => {
  const folder = testFolder(t);
  const store = openStore(folder);
  const second = runChild(`openStore(process.argv[1])`, folder);
  store.db.close();
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /database is locked/);
});

test("the spool keeps order, ignores a repeated ID and survives a killed process", (t) => {
  const folder = testFolder(t);
  const killed = runChild(`
    const spool = openSpool(openStore(process.argv[1]));
    for (const id of ["A1", "A2", "A1", "A3"]) spool.add(id, { message: { kind: "text", id, sentAt: 1, text: "secret words " + id, marked: true, replyTo: null } });
    spool.delivered(spool.next().seq);
    process.kill(process.pid, "SIGKILL");`, folder);
  assert.notEqual(killed.status, 0);
  const files = readdirSync(folder).map((name) => readFileSync(join(folder, name)).toString("latin1")).join("\n");
  assert.ok(!files.includes("secret words"));

  const store = openStore(folder);
  const spool = openSpool(store);
  spool.add("A1", text("A1", "already delivered"));
  const ids: string[] = [];
  for (let next = spool.next(); next; next = spool.next()) {
    ids.push(next.entry.message.id);
    spool.delivered(next.seq);
  }
  store.db.close();
  assert.deepEqual(ids, ["A2", "A3"]);
});

function runChild(code: string, folder: string) {
  const source = (name: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "..", "packages", "bridge", "src", name)).href);
  const script = `import { openStore } from ${source("store.ts")}; import { openSpool } from ${source("spool.ts")}; ${code}`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script, folder], { encoding: "utf8" });
}
