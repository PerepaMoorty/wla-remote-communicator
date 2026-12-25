import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { configSchema, loadConfig } from "@wla/shared";
import { z } from "zod";
import { testFolder } from "../helpers.ts";

const ROOT = join(import.meta.dirname, "..", "..");

test("the example is valid and fills in the defaults", () => {
  const config = loadConfig(join(ROOT, "config", "config.example.json"));
  assert.equal(config.expiryHours, 72);
  assert.equal(config.runner.fixAttempts, 3);
});

test("rejects wrong or unknown settings with a clear message", (t) => {
  const file = join(testFolder(t), "config.json");
  const good = JSON.parse(readFileSync(join(ROOT, "config", "config.example.json"), "utf8"));
  for (const [change, message] of [[{ expiryHours: "72" }, /expiryHours/], [{ securedPath: [] }, /securedPath/], [{ allowedRoots: ["Documents"] }, /full path/], [{ allowedRoots: [] }, /allowedRoots/]] as const) {
    writeFileSync(file, JSON.stringify({ ...good, ...change }));
    assert.throws(() => loadConfig(file), message);
  }
});

test("the published schema matches the code", () => {
  const published = JSON.parse(readFileSync(join(ROOT, "config", "config.schema.json"), "utf8"));
  assert.deepEqual(published, JSON.parse(JSON.stringify(z.toJSONSchema(configSchema, { io: "input" }))), "run: npm run schema");
});
