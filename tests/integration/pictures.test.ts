import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { search } from "../../packages/agent/src/search.ts";
import { testFolder } from "../helpers.ts";
import { CACHE, makeFixtures, testConfig, testIndex, testWorker, wholeFile } from "./index-helpers.ts";

// Public-domain (CC0) photos from Wikimedia Commons, downloaded once and never committed
const PHOTOS = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "photos.json"), "utf8")) as { url: string; description: string }[];
const DRAWN: [string, string][] = [["drawn1.png", "bar chart"], ["drawn2.webp", "chess board"], ["drawn3.jpg", "yellow smiley face"]];
const NOT_THERE = [
  "a giraffe", "wedding cake", "an aeroplane cockpit", "asdfgh qwerty", "income tax return form", "people playing cricket", "cat on a sofa",
  "a plate of biryani", "swimming pool", "snowman", "elephant in a river", "birthday party with balloons", "motorbike", "guitar", "purchase register",
];

async function photo(url: string): Promise<string> {
  const file = join(CACHE, "wla-photos", decodeURIComponent(basename(url)).replace(/^960px-/, ""));
  if (existsSync(file)) return file;
  mkdirSync(join(CACHE, "wla-photos"), { recursive: true });
  const response = await fetch(url, { headers: { "User-Agent": "picture-search-test/1.0" } });
  assert.ok(response.ok, `Test photo could not be downloaded (${response.status}); try again in a minute: ${url}`);
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  await new Promise((done) => setTimeout(done, 1000)); // the site asks for few requests
  return file;
}

test("finds pictures by what they show, and nothing for what they do not (FR-05, AT-03)", async (t) => {
  const worker = testWorker(wholeFile);
  const root = testFolder(wholeFile);
  const files = join(root, "files");
  mkdirSync(files);
  // Camera names, so that only the picture itself can help
  for (const [i, { url }] of PHOTOS.entries()) copyFileSync(await photo(url), join(files, `IMG_${1000 + i}.jpg`));
  makeFixtures("make_pictures.py", files);
  const wanted: [string, string][] = [...PHOTOS.map(({ description }, i): [string, string] => [`IMG_${1000 + i}.jpg`, description]), ...DRAWN];

  const index = testIndex(wholeFile, join(root, "index.db"), testConfig(files), worker);
  await index.scanNames();
  const start = performance.now();
  assert.deepEqual(await index.indexContents(), { done: wanted.length + 1, left: 0 });
  t.diagnostic(`${wanted.length} pictures read in ${((performance.now() - start) / 1000).toFixed(1)} s, with loading`);

  let first = 0;
  let listed = 0;
  let slowest = 0;
  for (const [name, picture] of wanted) {
    const begun = performance.now();
    const { matches } = await search(index, worker, { picture });
    slowest = Math.max(slowest, performance.now() - begun);
    const place = matches.findIndex((match) => match.name === name);
    if (place >= 0) listed++;
    if (place === 0) first++;
    else t.diagnostic(`"${picture}": ${place < 0 ? "missed" : `place ${place + 1}`}`);
  }
  const wrong = [];
  for (const picture of NOT_THERE) if ((await search(index, worker, { picture })).total) wrong.push(picture);
  t.diagnostic(`${listed} of ${wanted.length} in the first five, ${first} first; slowest search ${slowest.toFixed(0)} ms; found for things not there: ${wrong.join(", ") || "none"}`);
  assert.ok(listed >= wanted.length * 0.9, `only ${listed} of ${wanted.length}`);
  assert.ok(wrong.length <= 1, `nonsense was found for: ${wrong.join(", ")}`);
});
