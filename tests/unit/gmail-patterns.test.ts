import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { countUse, getPattern, savePattern } from "../../packages/control/src/patterns.ts";

test("keeps notes per account and kind, and asks for new ones after three months", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-08-26T10:00:00Z") });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kind = "session reschedule to a client";
  assert.equal(getPattern(db, "work", kind), null);
  assert.deepEqual([countUse(db, "work", kind), countUse(db, "Work", " Session  reschedule to a client ")], [1, 2]);
  assert.equal(getPattern(db, "work", kind), null, "counted, but nothing saved yet");
  savePattern(db, "work", kind, "Warm, short");
  assert.deepEqual(getPattern(db, "WORK", kind), { notes: "Warm, short", fresh: true, uses: 2 });
  assert.equal(getPattern(db, "personal", kind), null);

  t.mock.timers.setTime(Date.parse("2026-11-25T10:00:00Z"));
  assert.equal(getPattern(db, "work", kind)!.fresh, true);
  t.mock.timers.setTime(Date.parse("2026-11-27T10:00:00Z"));
  assert.equal(getPattern(db, "work", kind)!.fresh, false);
  savePattern(db, "work", kind, "Shorter");
  assert.deepEqual(getPattern(db, "work", kind), { notes: "Shorter", fresh: true, uses: 2 });
});
