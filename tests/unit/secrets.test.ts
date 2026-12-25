import assert from "node:assert/strict";
import test from "node:test";
import { REMOVED, removeSecrets } from "@wla/shared";

// Joined at run time so that no scanner mistakes these invented values for real keys
const fake = {
  aws: "AKIA" + "ABCDEFGHIJKLMNOP",
  github: "ghp_" + "a1B2".repeat(9),
  anthropic: "sk-ant-" + "api03-abcdefghijklmnopqrstuvwx",
  google: "AIza" + "a".repeat(35),
  jwt: "eyJ" + "hbGciOiJIUzI1NiJ9.eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0." + "abcdefghijklmnop",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
  cutPem: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc",
};

test("removes known key formats", () => {
  for (const [name, value] of Object.entries(fake)) {
    const { text, found } = removeSecrets(`before ${value} after`);
    assert.ok(!text.includes(value), name);
    assert.ok(found >= 1 && text.includes(REMOVED), name);
  }
});

test("removes labelled passwords and logins in addresses", () => {
  for (const line of ['password: hunter22', 'DB_PASSWORD=pa55word', '"api_key": "abcd-efgh"', "Wifi password is monsoon42", "postgres://me:s3cret@host/db"]) {
    const { text, found } = removeSecrets(line);
    assert.equal(found, 1, line);
    assert.ok(!/hunter22|pa55word|abcd-efgh|monsoon42|s3cret/.test(text), text);
  }
});

test("leaves ordinary text alone", () => {
  for (const line of ["The password is required for entry.", "Token of appreciation", "Secretary: see page 2", "GST invoice 27AAPFU0939F1ZV total 45,000", "Meet at 10:30 about the key points"]) {
    assert.deepEqual(removeSecrets(line), { text: line, found: 0 });
  }
});

test("odd or hostile text is scanned quickly", () => {
  for (const piece of ["a-", "a.", "eyJaaaaaaaaaaaa-", "password ", "a://b:", "sk-", "-----BEGIN PRIVATE KEY-----"]) {
    const start = performance.now();
    removeSecrets(piece.repeat(Math.ceil(300_000 / piece.length)));
    assert.ok(performance.now() - start < 2_000, `slow for ${piece}`);
  }
});
