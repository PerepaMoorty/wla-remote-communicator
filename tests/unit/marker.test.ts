import assert from "node:assert/strict";
import test from "node:test";
import { readMarker } from "@wla/shared";

test("accepts every way of writing the marker", () => {
  for (const message of ["#ai status", "#AI status", "# ai status", "#ai: status", "  #ai\nstatus  "]) {
    assert.equal(readMarker(message), "status", message);
  }
});

test("returns an empty request when nothing follows the marker", () => {
  for (const message of ["#ai", "#ai:", "# AI  "]) {
    assert.equal(readMarker(message), "", message);
  }
});

test("ignores messages that are not requests", () => {
  for (const message of ["", "buy milk", "ai status", "#aim higher", "#ai-news", "note #ai status"]) {
    assert.equal(readMarker(message), null, message);
  }
});

test("keeps the request text as typed", () => {
  assert.equal(readMarker('#ai Find "Flint: #ai plan"'), 'Find "Flint: #ai plan"');
});
