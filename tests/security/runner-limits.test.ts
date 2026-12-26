import assert from "node:assert/strict";
import { test } from "node:test";
import { isAlive, jobFolder, limits, runnerFor } from "../integration/runner-helpers.ts";

const run = (t: Parameters<typeof runnerFor>[0], code: string, own: Partial<typeof limits>) => {
  const { runner, jobs } = runnerFor(t);
  return runner.run({ jobId: "a", folder: jobFolder(jobs, code), internet: false, ...limits, ...own });
};

test("an endless loop is stopped at the time limit (ST-12)", async (t) => {
  const started = Date.now();
  const result = await run(t, "print('started', flush=True)\nwhile True: pass", { minutes: 0.2 }); // enough for Python to start on a busy laptop
  assert.match(result.problem!, /still running after 0\.2 minutes/);
  assert.equal(result.text, "started");
  assert.ok(Date.now() - started < 25_000);
});

test("memory stops at the limit, for one program and for several together (ST-12)", async (t) => {
  const alone = await run(t, "parts = []\nwhile True: parts.append(bytearray(10**7))", { memoryGB: 0.25 });
  assert.match(alone.problem!, /more than 0\.25 GB of memory/);
  const together = await run(t, `
import subprocess, sys, time
children = [subprocess.Popen([sys.executable, "-c", "import time; x = bytearray(10**8); time.sleep(3)"], stderr=subprocess.DEVNULL) for _ in range(5)]
time.sleep(1.5)
print(sum(child.poll() is None for child in children))
sys.exit(1)`, { memoryGB: 0.25 });
  assert.match(together.problem!, /memory/);
  assert.ok(Number(together.text) <= 2, `${together.text} programs with 100 MB each were running`);
});

test("endless programs stop at the limit, and none is left (ST-12)", async (t) => {
  const result = await run(t, `
import subprocess, sys
started = []
try:
    while len(started) < 100: started.append(subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"]).pid)
except OSError: pass
print(*started)`, {});
  const pids = result.text.split(" ").map(Number);
  assert.ok(pids.length > 1 && pids.length < 16, `${pids.length} programs were started`);
  assert.deepEqual(pids.filter(isAlive), []);
});

test("filling the disk is stopped, also through a hidden stream (ST-12)", async (t) => {
  const fill = (name: string) => `
block = b"x" * 10**7
with open("${name}", "wb") as file:
    for _ in range(600): file.write(block)`;
  assert.match((await run(t, fill("out/big.bin"), { diskGB: 0.1 })).problem!, /more than 0\.1 GB/);
  assert.match((await run(t, fill("out/small.txt:hidden"), { diskGB: 0.1 })).problem!, /more than 0\.1 GB/);
});
