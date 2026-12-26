import assert from "node:assert/strict";
import test from "node:test";
import { checkCode } from "../../packages/control/src/one-time-code.ts";

const secret = Buffer.from("12345678901234567890"); // the published test secret of RFC 6238
const at = (seconds: number) => seconds * 1000;

test("accepts the codes published in RFC 6238", () => {
  assert.equal(checkCode(secret, "287082", at(59), 0), 1);
  assert.equal(checkCode(secret, "081804", at(1111111109), 0), 37037036);
  assert.equal(checkCode(secret, "279037", at(2000000000), 0), 66666666);
});

test("refuses a code that is wrong, too old or already used", () => {
  assert.equal(checkCode(secret, "287083", at(59), 0), null);
  assert.equal(checkCode(secret, "287082", at(89), 0), 1, "one step late is allowed");
  assert.equal(checkCode(secret, "287082", at(90), 0), null, "two steps late is not");
  assert.equal(checkCode(secret, "287082", at(59), 1), null, "a used code does not work again");
});
