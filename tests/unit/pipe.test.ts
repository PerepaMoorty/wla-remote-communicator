import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { connect, createKeys, listen, pipePath, ShownError } from "@wla/shared";
import { testFolder } from "../helpers.ts";

const newPipe = () => pipePath(`wla-test-${randomBytes(6).toString("hex")}`);

async function start(t: TestContext) {
  const keys = testFolder(t);
  createKeys(keys);
  const pipe = newPipe();
  const refused: string[] = [];
  const server = await listen({
    keys, pipe,
    handlers: (role) => ({
      whoami: () => role,
      echo: (value) => value,
      fail: () => { throw new ShownError("sign in again"); },
    }),
    onRefused: (reason) => refused.push(reason),
  });
  t.after(() => server.close());
  return { keys, pipe, server, refused };
}

test("both sides can call each other", async (t) => {
  const { keys, pipe, server } = await start(t);
  const agent = await connect({ role: "agent", keys, pipe, handlers: { double: ({ n }) => n * 2 } });
  assert.equal(await agent.call("whoami"), "agent");
  assert.equal(await server.get("agent")!.call("double", { n: 21 }), 42);
  const big = "é\n".repeat(400_000);
  assert.equal(await agent.call("echo", big), big);
  await assert.rejects(agent.call("fail"), (error) => error instanceof ShownError && error.message === "sign in again");
  await assert.rejects(agent.call("constructor"), /Unknown method/);
});

test("refuses a process with the wrong key", async (t) => {
  const { keys, pipe, server, refused } = await start(t);
  const wrong = testFolder(t);
  createKeys(wrong);
  await assert.rejects(connect({ role: "agent", keys: wrong, pipe }), /not control/);
  // An attacker that skips checking control still cannot get in
  const socket = createConnection(pipe);
  socket.on("error", () => {});
  socket.write(JSON.stringify({ role: "agent", nonce: "0".repeat(64) }) + "\n");
  await new Promise((done) => socket.once("data", done));
  socket.write(JSON.stringify({ proof: "0".repeat(64) }) + "\n");
  await new Promise((done) => socket.once("close", done));
  assert.equal(server.get("agent"), undefined);
  assert.ok(refused.includes("Wrong key for agent"));
  await (await connect({ role: "bridge", keys, pipe })).call("whoami");
});

test("one role cannot use its key to act as another", async (t) => {
  const { keys, pipe } = await start(t);
  const stolen = testFolder(t);
  createKeys(stolen);
  const { readFileSync } = await import("node:fs");
  writeFileSync(join(stolen, "desktop.key"), readFileSync(join(keys, "agent.key")));
  await assert.rejects(connect({ role: "desktop", keys: stolen, pipe }));
});

test("a client refuses a fake control", async (t) => {
  const keys = testFolder(t);
  createKeys(keys);
  const pipe = newPipe();
  const received: string[] = [];
  const fake = createServer((socket) => socket.on("error", () => {}).on("data", (data) => {
    received.push(String(data));
    socket.write(JSON.stringify({ nonce: "1".repeat(64), proof: "2".repeat(64) }) + "\n");
  }));
  await new Promise<void>((done) => fake.listen(pipe, done));
  t.after(() => fake.close());
  await assert.rejects(connect({ role: "agent", keys, pipe }), /not control/);
  const key = (await import("node:fs")).readFileSync(join(keys, "agent.key"), "utf8");
  assert.ok(!received.join().includes(key));
});

test("waiting calls fail when the connection drops", async (t) => {
  const keys = testFolder(t);
  createKeys(keys);
  const pipe = newPipe();
  const server = await listen({ keys, pipe, handlers: () => ({ never: () => new Promise(() => {}) }) });
  const agent = await connect({ role: "agent", keys, pipe });
  const call = agent.call("never");
  await server.close();
  await assert.rejects(call, /closed/);
  assert.equal(agent.open, false);
});

test("a request that arrives together with the end of the sign-in is not lost", async (t) => {
  const keys = testFolder(t);
  createKeys(keys);
  const [pipe, slow] = [newPipe(), newPipe()];
  const answers: Promise<unknown>[] = [];
  const server = await listen({ keys, pipe, handlers: () => ({}), onConnect: (_, connection) => void answers.push(connection.call("first"), connection.call("second")) });
  t.after(() => server.close());
  // Passes everything on, but what control sends within 50 ms arrives as one block, as on a busy laptop
  const relay = createServer((client) => {
    const control = createConnection(pipe);
    let block: Buffer[] = [];
    control.on("data", (data) => {
      if (!block.length) setTimeout(() => (client.write(Buffer.concat(block)), (block = [])), 50);
      block.push(data as Buffer);
    });
    client.on("data", (data) => control.write(data));
    client.on("close", () => control.destroy());
    control.on("close", () => client.destroy());
  });
  await new Promise<void>((done) => relay.listen(slow, done));
  t.after(() => relay.close());
  const agent = await connect({ role: "agent", keys, pipe: slow, handlers: { first: () => 1, second: () => 2 } });
  t.after(() => agent.close());
  assert.deepEqual(await Promise.race([Promise.all(answers), new Promise((done) => setTimeout(done, 2_000, "lost"))]), [1, 2]);
});

test("control hears that a process is gone before the calls to it fail, also when the process is already back", async (t) => {
  const keys = testFolder(t);
  createKeys(keys);
  const pipe = newPipe();
  const events: string[] = [];
  let called = Promise.withResolvers<void>();
  const server = await listen({
    keys, pipe, handlers: () => ({}), onDisconnect: () => void events.push("gone"),
    onConnect: (_, connection) => void connection.call("work").catch(() => (events.push("call failed"), called.resolve())),
  });
  t.after(() => server.close());
  const forever = { work: () => new Promise(() => {}) };
  const first = await connect({ role: "agent", keys, pipe, handlers: forever });
  first.close();
  await called.promise;
  assert.deepEqual(events, ["gone", "call failed"]);
  events.length = 0;
  called = Promise.withResolvers();
  await connect({ role: "agent", keys, pipe, handlers: forever });
  const back = await connect({ role: "agent", keys, pipe, handlers: forever }); // the old connection is still open
  t.after(() => back.close());
  await called.promise;
  assert.deepEqual(events, ["gone", "call failed"]);
  assert.ok(server.get("agent")!.open);
});
