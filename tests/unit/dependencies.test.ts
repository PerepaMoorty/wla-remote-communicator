import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const PROJECT = join(import.meta.dirname, "..", "..");
const listed = new Map(readFileSync(join(PROJECT, "DEPENDENCIES.md"), "utf8").split("\n").filter((line) => line.startsWith("| `"))
  .flatMap((line) => {
    const [, names, versions] = line.split("|").map((cell) => cell.trim());
    return names!.split(", ").map((name, i): [string, string] => [name.replaceAll("`", ""), versions!.split(", ")[i] ?? versions!]);
  }));

test("every direct package is listed with the exact version in use (AT-20, SR-08)", () => {
  const folders = [PROJECT, ...readdirSync(join(PROJECT, "packages")).map((name) => join(PROJECT, "packages", name))];
  for (const folder of folders) {
    const { dependencies = {}, devDependencies = {} } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    for (const [name, version] of Object.entries<string>({ ...dependencies, ...devDependencies })) {
      if (name.startsWith("@wla/")) continue;
      assert.match(version, /^\d+\.\d+\.\d+$/, `${name} has no exact version`);
      assert.equal(listed.get(name), version, name);
    }
  }
});

test("every direct Python package is listed with the exact version in use (AT-20, SR-08)", () => {
  for (const file of ["agent/python/requirements.txt", "agent/python/requirements-test.txt", "runner/requirements.txt"]) {
    const path = join(PROJECT, "packages", file);
    assert.ok(existsSync(path));
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const [, name, version] = /^([\w.-]+)==(\S+)/.exec(line) ?? [];
      if (name && !/# needed by/.test(line)) assert.equal(listed.get(name.toLowerCase()), version, `${name} in ${file}`);
    }
  }
});
