import assert from "node:assert/strict";
import { test } from "node:test";
import { afterKeyword } from "@wla/shared";

test("finds the request after the spoken keyword", () => {
  for (const text of ["Agent, open it.", "agent open it.", "Agent. open it.", " AGENT - open it.", "Agent: open it.", "\"Agent,\" open it.", "...agent… open it."]) {
    assert.equal(afterKeyword(text, "agent"), "open it.", text);
  }
  assert.equal(afterKeyword("Agent.", "agent"), "");
  assert.equal(afterKeyword("C++, open it", "c++"), "open it");
});

test("ignores notes that do not begin with the keyword", () => {
  for (const text of ["", "The agent called.", "Agents are coming.", "Agent's fee is due.", "Agency, open it", "Reagent, open it", "Agenté", "Agent7 is a film"]) {
    assert.equal(afterKeyword(text, "agent"), null, text);
  }
});
