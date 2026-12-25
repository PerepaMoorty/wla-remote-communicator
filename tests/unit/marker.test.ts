import assert from "node:assert/strict";
import test from "node:test";
import { readMarker } from "@wla/shared";
import { help } from "../../packages/control/src/commands.ts";

test("accepts every way of writing the marker", () => {
  for (const message of ["&ai status", "&AI status", "& ai status", "&ai: status", "  &ai\nstatus  "]) {
    assert.equal(readMarker(message), "status", message);
  }
});

test("returns an empty request when nothing follows the marker", () => {
  for (const message of ["&ai", "&ai:", "& AI  "]) {
    assert.equal(readMarker(message), "", message);
  }
});

test("ignores messages that are not requests", () => {
  for (const message of ["", "buy milk", "ai status", "&aim higher", "&ai-news", "note &ai status"]) {
    assert.equal(readMarker(message), null, message);
  }
});

test("only the sign and word from the configuration count", () => {
  assert.equal(readMarker("#ai status", "#ai"), "status");
  assert.equal(readMarker("&ai status", "#ai"), null);
  assert.equal(readMarker("#ai status", "&ai"), null);
  assert.equal(readMarker("&jarvis status", "&jarvis"), "status");
});

test("keeps the request text as typed", () => {
  assert.equal(readMarker('&ai Find "Flint: &ai plan"'), 'Find "Flint: &ai plan"');
});

test("the help text shows the token from the configuration", () => {
  assert.match(help("&ai"), /^&ai status$/m);
  assert.ok(!help("&ai").includes("#"));
});
