import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, test } from "node:test";
import type { FileIndex } from "../../packages/agent/src/indexer.ts";
import { search, type Query } from "../../packages/agent/src/search.ts";
import type { Worker } from "../../packages/agent/src/worker.ts";
import { testFolder } from "../helpers.ts";
import { makeFixtures, testConfig, testIndex, testWorker, wholeFile } from "./index-helpers.ts";

// An invented folder: files that will be asked for and close relatives of them, among 300 others.
// [path, day changed, text]
const FILES: [string, string, string][] = [
  ["GST/GST_Return_Mar-2026.pdf", "2026-04-18", "Goods and services tax return for March 2026. Output tax 48,210."],
  ["GST/GST_Return_Feb-2026.pdf", "2026-03-17", "Goods and services tax return for February 2026. Output tax 39,870."],
  ["GST/GST_Return_Mar-2025.pdf", "2025-04-19", "Goods and services tax return for March 2025. Output tax 31,002."],
  ["GST/purchase register Q4.xlsx", "2026-04-10", "Supplier|Invoice|Tax\nNorthwind Traders|NW-118|1800"],
  ["Rent/Lease Agreement - Maple Street.docx", "2025-06-02", "The tenant shall give a notice period of ninety days before leaving."],
  ["Rent/Lease Agreement - Harbour Road.docx", "2024-02-11", "The tenant shall give a notice period of thirty days before leaving."],
  ["Rent/rent-receipt-april.pdf", "2026-04-02", "Received with thanks the rent for April."],
  ["Rent/rent-receipt-may.pdf", "2026-05-02", "Received with thanks the rent for May."],
  ["Work/Quarterly_Report_Final_v2.docx", "2026-04-22", "Revenue rose by eleven percent because of the new warehouse in Pune."],
  ["Work/Quarterly_Report_draft.docx", "2026-04-15", "Revenue figures are still to be confirmed."],
  ["Work/ProjectPhoenixPlan.pptx", "2026-01-20", "Phoenix moves the billing system to the new data centre by June."],
  ["Work/meeting notes 12 Feb.md", "2026-02-12", "Decided to postpone the trade fair until the monsoon is over."],
  ["Work/meeting notes 26 Feb.md", "2026-02-26", "Decided to hire two more drivers for the northern route."],
  ["Work/budget2026.xlsx", "2026-01-05", "Item|Amount\nVehicle insurance|42000\nOffice plants|3500"],
  ["Work/budget2025.xlsx", "2025-01-08", "Item|Amount\nVehicle insurance|40000"],
  ["Work/Employee Handbook.pdf", "2023-08-14", "Employees may carry forward at most twelve days of unused leave."],
  ["Work/Vendor Contract - Bluebird Logistics.pdf", "2025-11-30", "Bluebird Logistics will deliver within two working days. Penalty clause: one percent per day."],
  ["Work/Vendor Contract - Redwood Supplies.pdf", "2025-11-12", "Redwood Supplies will deliver within five working days."],
  ["Personal/Resume_2026.docx", "2026-02-01", "Experienced accountant looking for a position in audit."],
  ["Personal/Cover letter Acme.docx", "2026-02-03", "I am writing to apply for the position of senior accountant at Acme."],
  ["Personal/flight ticket Goa.pdf", "2026-03-05", "Booking reference QZ7L2M. Departure 06:40 from terminal two."],
  ["Personal/hotel-booking-goa.pdf", "2026-03-06", "Two nights with breakfast. Free cancellation until 20 March."],
  ["Personal/car insurance policy.pdf", "2025-09-09", "The policy covers damage by flood and storm."],
  ["Personal/health insurance policy.pdf", "2025-10-01", "The policy covers hospital stays of more than 24 hours."],
  ["Personal/electricity bill Nov.pdf", "2025-11-21", "Units used: 312. Pay by the fifth of December."],
  ["Personal/Biryani recipe.txt", "2024-12-24", "Soak the basmati rice for half an hour and fry the onions until golden."],
  ["Personal/reading list.txt", "2025-05-05", "Books to borrow from the library this summer."],
  ["Downloads/invoice (3).pdf", "2026-05-11", "Invoice from Sunrise Printers for 500 brochures."],
  ["Downloads/statement_acct_0526.pdf", "2026-06-01", "Opening balance 12,400. Closing balance 9,150."],
  ["Downloads/camera-manual.pdf", "2025-07-07", "Hold the shutter button for three seconds to reset the camera."],
  ["Downloads/Wedding_Guest_List.xlsx", "2025-12-01", "Family|Guests\nIyer|4\nFernandes|3"],
  ["Code/convert_units.py", "2025-03-03", "def miles_to_kilometres(miles):\n    return miles * 1.609344"],
  ["Code/server-config.yaml", "2025-08-08", "port: 8080\nworkers: 4"],
];

// What Claude would pass on for 30 requests, with the typing mistakes people make. [query, file expected in the first five]
const REQUESTS: [Query, string][] = [
  [{ name: "gst return march 2026" }, "GST_Return_Mar-2026.pdf"],
  [{ name: "GST_Return_Feb-2026" }, "GST_Return_Feb-2026.pdf"],
  [{ name: "gst retrun mar" }, "GST_Return_Mar-2026.pdf"],
  [{ name: "purchse register" }, "purchase register Q4.xlsx"],
  [{ name: "lease agrement maple" }, "Lease Agreement - Maple Street.docx"],
  [{ name: "maple street lease" }, "Lease Agreement - Maple Street.docx"],
  [{ text: "notice period of ninety days" }, "Lease Agreement - Maple Street.docx"],
  [{ name: "rent reciept", from: "2026-05-01", to: "2026-05-31" }, "rent-receipt-may.pdf"],
  [{ name: "quaterly report final" }, "Quarterly_Report_Final_v2.docx"],
  [{ text: "warehouse in Pune", type: "word" }, "Quarterly_Report_Final_v2.docx"],
  [{ name: "phoenix plan" }, "ProjectPhoenixPlan.pptx"],
  [{ name: "pheonix", type: "presentation" }, "ProjectPhoenixPlan.pptx"],
  [{ name: "notes feb 12" }, "meeting notes 12 Feb.md"],
  [{ text: "trade fair postponed monsoon" }, "meeting notes 12 Feb.md"],
  [{ name: "budget 2026" }, "budget2026.xlsx"],
  [{ text: "vehicle insurance", type: "excel", from: "2026-01-01" }, "budget2026.xlsx"],
  [{ text: "carry forward unused leave" }, "Employee Handbook.pdf"],
  [{ name: "bluebird contract" }, "Vendor Contract - Bluebird Logistics.pdf"],
  [{ text: "penalty clause per day" }, "Vendor Contract - Bluebird Logistics.pdf"],
  [{ name: "resume" }, "Resume_2026.docx"],
  [{ name: "acme cover leter" }, "Cover letter Acme.docx"],
  [{ name: "goa ticket", type: "pdf" }, "flight ticket Goa.pdf"],
  [{ name: "car insurence" }, "car insurance policy.pdf"],
  [{ name: "electricty bill november" }, "electricity bill Nov.pdf"],
  [{ text: "biryani soak basmati rice for one hour" }, "Biryani recipe.txt"],
  [{ name: "invoice", folder: "downloads" }, "invoice (3).pdf"],
  [{ type: "pdf", folder: "download", from: "2026-06-01", to: "2026-06-01" }, "statement_acct_0526.pdf"],
  [{ name: "weding guests list" }, "Wedding_Guest_List.xlsx"],
  [{ text: "reset the camera" }, "camera-manual.pdf"],
  [{ name: "convertunits" }, "convert_units.py"],
];

let index: FileIndex;
let worker: Worker;

before(async () => {
  const root = testFolder(wholeFile);
  const files = join(root, "files");
  worker = testWorker(wholeFile);

  const all = FILES.map(([path, day, text]) => ({ path: join(files, path), day, text }));
  const subjects = ["invoice", "report", "notes", "letter", "schedule", "minutes", "policy", "receipt", "plan", "list"];
  const owners = ["Orchid", "Granite", "Falcon", "Juniper", "Cobalt", "Willow"];
  for (let i = 0; i < 300; i++) {
    const [subject, owner] = [subjects[i % 10]!, owners[Math.floor(i / 10) % 6]!];
    const day = new Date(Date.UTC(2023, 0, 1 + i * 4)).toISOString().slice(0, 10);
    all.push({
      path: join(files, "Archive", owner, `${owner} ${subject} ${day}.${["txt", "md", "csv"][i % 3]}`), day,
      text: `${subject} number ${i} for ${owner}. Checked by the office in ${owner} on ${day}. Days, rent, tax and leave are listed.`,
    });
  }
  const [office, plain] = [all.filter((f) => /\.(docx|xlsx|pptx|pdf)$/.test(f.path)), all.filter((f) => !/\.(docx|xlsx|pptx|pdf)$/.test(f.path))];
  makeFixtures("make_documents.py", office);
  for (const { path, text } of plain) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  for (const { path, day } of all) utimesSync(path, new Date(`${day}T10:00:00+05:30`), new Date(`${day}T10:00:00+05:30`));

  index = testIndex(wholeFile, join(root, "index.db"), testConfig(files), worker);
  assert.deepEqual(await index.scanNames(), { added: 333, changed: 0, removed: 0 });
  assert.deepEqual(await index.indexContents(), { done: 333, left: 0 });
});

test("finds the right file for at least 27 of 30 requests (QR-01, AT-21)", async (t) => {
  let right = 0;
  let first = 0;
  let slowest = 0;
  for (const [query, expected] of REQUESTS) {
    const start = performance.now();
    const { matches, total } = await search(index, worker, query);
    slowest = Math.max(slowest, performance.now() - start);
    const place = matches.findIndex((match) => match.name === expected);
    if (place >= 0) right++;
    if (place === 0) first++;
    if (place !== 0) t.diagnostic(`${JSON.stringify(query)}: ${place < 0 ? "missed" : `place ${place + 1}`}; ${total} found: ${matches.map((m) => m.name).join(", ")}`);
  }
  t.diagnostic(`${right} of 30 in the first five, ${first} of 30 first; slowest search ${slowest.toFixed(0)} ms`);
  assert.ok(right >= 27, `only ${right} of 30`);
});

const names = async (query: Query) => (await search(index, worker, { limit: 10, ...query })).matches.map((match) => match.name);

test("ranks exact names first, then part of a name, then text; newer first when equal", async () => {
  const { matches } = await search(index, worker, { name: "budget2025" });
  assert.deepEqual(matches.map((m) => [m.name, m.matchedBy]), [["budget2025.xlsx", "exact name"]]);
  const both = await search(index, worker, { name: "lease agreement" });
  assert.deepEqual(both.matches.map((m) => [m.name, m.matchedBy]), [
    ["Lease Agreement - Maple Street.docx", "name"], ["Lease Agreement - Harbour Road.docx", "name"]]);
  const text = await search(index, worker, { text: "notice period of thirty days" });
  assert.equal(text.matches[0]!.matchedBy, "text");
  assert.match(text.matches[0]!.excerpt!, /notice period of thirty days/);
});

test("type, folder and dates are strict, and days follow India time", async () => {
  assert.deepEqual(await names({ name: "goa", type: "pdf", from: "2026-03-06" }), ["hotel-booking-goa.pdf"]);
  assert.deepEqual(await names({ name: "gst", type: "spreadsheet" }), ["purchase register Q4.xlsx"]);
  assert.deepEqual(await names({ name: "budget", folder: "Downloads" }), []);
  assert.deepEqual(await names({ folder: "no such folder" }), []);

  const { matches } = await search(index, worker, { name: "resume" });
  const { path } = index.file(matches[0]!.id)!;
  for (const [time, day] of [["2026-02-10T18:29:59Z", "2026-02-10"], ["2026-02-10T18:30:00Z", "2026-02-11"]] as const) {
    utimesSync(path, new Date(time), new Date(time));
    await index.scanNames();
    assert.deepEqual(await names({ name: "resume", from: day, to: day }), ["Resume_2026.docx"], time);
  }
  assert.equal((await search(index, worker, { name: "resume" })).matches[0]!.modified, "2026-02-11 00:00");
  await assert.rejects(search(index, worker, { from: "2026-02-30" }), /not a date/);
  await assert.rejects(search(index, worker, { to: "last week" }), /not a date/);
});

test("shows five of many and gives the full number", async () => {
  const { matches, total } = await search(index, worker, { name: "orchid", type: "txt" });
  assert.equal(matches.length, 5);
  assert.equal(total, 20); // of the 50 files for Orchid, every third is .txt
  assert.deepEqual([...matches].sort((a, b) => (a.modified < b.modified ? 1 : -1)), matches);
});

test("search syntax in a question is only text", async () => {
  for (const text of ['"', "'; DROP TABLE files; --", "NEAR(a b)", "text:lease OR *", "a AND", "^lease", "(((", "lease*", "{name}:x", "-", "\0", "%", "🙂"]) {
    for (const query of [{ text }, { name: text }, { text, name: text, folder: text, type: text }]) await search(index, worker, query);
  }
  assert.equal((await search(index, worker, { text: '"notice" AND (period' })).total, 0, "AND is a word here, not a command");
  assert.deepEqual(await names({ text: 'ninety "days" before leaving' }), ["Lease Agreement - Maple Street.docx"]);
});
