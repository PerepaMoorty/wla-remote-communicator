import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Control } from "../../packages/control/src/control.ts";
import { permissionProblem } from "../../packages/control/src/permission-check.ts";
import { ready, setUp } from "./control-setup.ts";

const SECOND = 1_000;
type Setup = ReturnType<typeof setUp>;
const leave = (h: Setup, name: string) => { const file = join(h.folders.control, name); writeFileSync(file, "x"); return file; };
const count = (h: Setup, text: RegExp) => h.texts().filter((message) => text.test(message)).length;

test("says once that it is running, and only when every part is ready", async (t) => {
  const h = setUp(t);
  const file = leave(h, "announce-start");
  await h.pass(3 * SECOND, SECOND);
  assert.equal(count(h, /up and running/), 0, "the backlog has not arrived yet");
  h.control.backlogFinished();
  for (const part of ["agent", "runner", "bridge"] as const) {
    h.online[part] = false;
    await h.pass(3 * SECOND, SECOND);
    assert.equal(count(h, /up and running/), 0, part);
    h.online[part] = true;
  }
  await h.pass(5 * SECOND, SECOND);
  assert.equal(count(h, /up and running/), 1);
  assert.ok(!existsSync(file));
});

test("starts without a message when no script asked for one", async (t) => {
  const h = await ready(t);
  await h.pass(5 * SECOND, SECOND);
  assert.deepEqual(h.texts(), []);
});

test("does not claim to be running before the permission check has passed", async (t) => {
  const h = setUp(t);
  let problem: string | null = "the permission check has not run since the laptop started";
  const links = { bridge: () => ({ send: async (message: any) => void h.sent.push(message) }), agent: () => ({}), runner: () => ({}), desktop: () => undefined } as any;
  const control = new Control({ db: h.db, config: h.config, folders: h.folders, links, vault: h.vault, clock: () => h.time.now, problem: (since) => (since ? problem : null) });
  leave(h, "announce-start");
  control.backlogFinished();
  control.tick();
  assert.equal(count(h, /up and running/), 0);
  problem = null;
  control.tick();
  assert.equal(count(h, /up and running\. Nobody is signed in/), 1);
});

test("a check from before the laptop started does not count", (t) => {
  const { folders } = setUp(t);
  const checked = Date.now() - 60 * SECOND;
  writeFileSync(join(folders.control, "permissions-ok.json"), JSON.stringify({ ok: true, checkedAt: new Date(checked).toISOString() }));
  assert.equal(permissionProblem(folders, checked - SECOND), null);
  assert.match(permissionProblem(folders, checked + SECOND)!, /since the laptop started/);
});

test("says that it is being stopped, and lets the script go on only when that is sent", async (t) => {
  const h = await ready(t);
  h.online.bridge = false;
  const file = leave(h, "announce-stop");
  await h.pass(3 * SECOND, SECOND);
  assert.ok(existsSync(file));
  h.online.bridge = true;
  await h.pass(3 * SECOND, SECOND);
  assert.equal(count(h, /Stopped at the laptop/), 1);
  assert.ok(!existsSync(file));
});

test("stays silent and off after the stop command, also when the laptop starts again", async (t) => {
  const h = await ready(t);
  await h.say("stop");
  const files = [leave(h, "announce-start"), leave(h, "announce-stop")];
  await h.pass(5 * SECOND, SECOND);
  assert.equal(count(h, /up and running|Stopped at the laptop/), 0);
  assert.ok(files.every((file) => !existsSync(file)));
  assert.equal(h.control.stopped, true);
});
