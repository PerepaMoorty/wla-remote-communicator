import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openVault } from "@wla/shared";
import { testFolder } from "../helpers.ts";

test("encrypts, reopens with the same key and notices changes", (t) => {
  const folder = testFolder(t);
  const locked = openVault(folder).encrypt("session data");
  assert.ok(!locked.includes("session data"));
  assert.ok(readFileSync(join(folder, "vault.key")).length > 100, "the key itself is stored encrypted");
  const again = openVault(folder);
  assert.equal(again.decrypt(locked).toString(), "session data");
  locked[locked.length - 1]! ^= 1;
  assert.throws(() => again.decrypt(locked));
  assert.throws(() => openVault(testFolder(t)).decrypt(again.encrypt("x")));
});
