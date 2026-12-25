import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { afterKeyword } from "@wla/shared";
import { testFolder } from "../helpers.ts";
import { makeFixtures, testWorker, wholeFile } from "./index-helpers.ts";

const worker = testWorker(wholeFile);
const folder = testFolder(wholeFile);

// Spoken request, and the words without which it would lead to another task
const REQUESTS: [string, RegExp][] = [
  ["what is the battery level?", /battery level/i],
  ["find the lease agreement for Maple Street.", /find.*lease agreement.*maple street/i],
  ["send me the GST return for March 2026.", /send.*gst return.*march 2026/i],
  ["open Power BI.", /open power ?bi/i],
  ["convert the agenda to PDF.", /convert.*agenda.*pdf/i],
  ["do I have a photo of the red car?", /do i have.*photo.*red car/i],
  ["close Excel.", /close excel/i],
  ["draft an email to Ravi about the late delivery.", /draft.*e-?mail to ravi.*late delivery/i],
  ["what did you do today?", /what did you do today/i],
  ["download the annual report from the company website.", /download.*annual report.*website/i],
  ["merge the two invoices from last week into one file.", /merge.*two invoices.*last week.*one file/i],
  ["how much disk space is left?", /how much disk space/i],
  ["find the picture of the dog on the beach.", /picture.*dog.*beach/i],
  ["read the meeting notes from the twelfth of February.", /meeting notes.*(twelfth|12).*february|february 12/i],
  ["look up the exchange rate for the euro.", /exchange rate.*euro/i],
  ["list my saved tools.", /list my saved tools/i],
  ["change the title of the budget document to final.", /change.*title.*budget.*final/i],
  ["is there a copy of the insurance policy in Downloads?", /copy.*insurance policy.*downloads/i],
  ["rename the columns in the sales spreadsheet.", /rename.*columns.*sales spreadsheet/i],
  ["make a chart of the electricity bills.", /chart.*electricity bills/i],
];
const REMINDERS = [
  "Remember to buy milk and call the plumber tomorrow.",
  "The agent called about the flat, so ring him back on Monday.",
  "Agents are coming to see the house at five.",
  "Send the agent the signed papers before Friday.",
  "Note to self, the travel agency closes at six.",
];

function speak(texts: { text: string; noise: number | null }[]) {
  const notes = texts.map((note, i) => ({
    ...note, path: join(folder, `${i}.ogg`), voice: i % 2 ? "Zira" : "David", rate: (i % 5) - 1, // from slow to fast
  }));
  makeFixtures("make_speech.py", notes);
  return notes.map((note) => ({ ...note, audio: readFileSync(note.path) }));
}

test("20 spoken requests lead to the right task and 5 reminders are ignored (FR-33, QR-07, AT-32)", async (t) => {
  // A third in silence, a third with slight noise, a third with clear traffic noise
  const noise = (i: number) => [null, 20, 10][i % 3]!;
  const notes = speak([...REQUESTS.map(([text]) => `Agent, ${text}`), ...REMINDERS].map((text, i) => ({ text, noise: noise(i) })));
  const times: number[] = [];
  let right = 0;
  for (const [i, note] of notes.entries()) {
    const start = performance.now();
    const heard = await worker.transcribe(note.audio);
    times.push(performance.now() - start);
    const request = afterKeyword(heard.text, "agent");
    if (i >= REQUESTS.length) {
      assert.equal(request, null, `a reminder was taken as a request: ${heard.text}`);
      continue;
    }
    const good = request !== null && heard.clear && REQUESTS[i]![1].test(request);
    if (good) right++;
    else t.diagnostic(`"${note.text}" was heard as "${heard.text}"${heard.clear ? "" : " (unclear)"}`);
  }
  const [first, ...rest] = times;
  t.diagnostic(`${right} of 20 right, 5 of 5 ignored; first note ${first!.toFixed(0)} ms with loading, then up to ${Math.max(...rest).toFixed(0)} ms`);
  assert.ok(right >= 18, `only ${right} of 20`);
});

test("speech lost in noise is not reported as clear", async (t) => {
  const notes = speak([...[...REQUESTS.slice(0, 3), ...REQUESTS.slice(17, 20)].map(([text]) => ({ text: `Agent, ${text}`, noise: -10 })),
    { text: "", noise: 0 }, { text: "", noise: null }]);
  const heard = [];
  for (const { audio } of notes) heard.push(await worker.transcribe(audio));
  assert.deepEqual(heard.slice(-2), [{ text: "", clear: false }, { text: "", clear: false }]);
  const wrong = heard.filter(({ clear, text }) => clear && afterKeyword(text, "agent") !== null);
  t.diagnostic(`${heard.filter((one) => !one.clear).length} of 8 marked unclear`);
  assert.deepEqual(wrong, [], "a request must not be guessed from noise");
  await assert.rejects(worker.transcribe(Buffer.from("not a recording")), /could not be read/);
});
