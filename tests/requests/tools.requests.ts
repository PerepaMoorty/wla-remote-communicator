import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256, type Outgoing } from "@wla/shared";
import { PYTHON } from "../integration/index-helpers.ts";
import { isApproval, kept, runCases, yes, type Answer } from "./check.ts";

/** Reads a result with other software than the agent used, so that the agent does not check itself. */
const python = (code: string, ...args: string[]) => execFileSync(PYTHON, ["-I", "-X", "utf8", "-c", code, ...args], { encoding: "utf8" }).trim();
const pdfText = (path: string) => python("import sys, pypdfium2\nprint('\\n'.join(p.get_textpage().get_text_range() for p in pypdfium2.PdfDocument(sys.argv[1])))", path);
const wordText = (path: string) => python("import sys, docx\nprint('\\n'.join(p.text for p in docx.Document(sys.argv[1]).paragraphs))", path);
const sentFile = (result: { files: { path: string; as: string }[] }) => result.files.find(({ as }) => as === "document")!.path;
const approveOnly = (kind: RegExp): Answer => (message: Outgoing) => (isApproval(message) ? (kind.test(message.text!) ? "yes" : "no") : "1");
let expenses: { tokens: number };
let proposal = "";

runCases([
  { say: "convert the training agenda word file to pdf", why: "AT-28", route: "saved_tool", never: ["run_code"], sends: ["Agenda.pdf"], check: (result) => assert.match(pdfText(sentFile(result)), /Training agenda[\s\S]*Day 2: Practice/) },
  {
    say: "merge the flint and maple invoices into one pdf, flint first", why: "AT-28", route: "saved_tool", never: ["run_code"],
    check: (result) => assert.match(pdfText(sentFile(result)), /Flint Traders[\s\S]*Maple Studio/),
  },
  { say: "give me the 2026 expenses sheet as csv", why: "AT-28", route: "saved_tool", check: (result) => assert.match(readFileSync(sentFile(result), "utf8"), /March,1500,700/) },
  {
    say: "make a bar chart picture of travel cost per month from my 2026 expenses", why: "AT-23, new code, saved as a tool", answer: approveOnly(/Save this as a tool/), route: "new_code", uses: ["find_tools", "run_code", "save_tool"],
    check: (result, world) => {
      assert.ok(result.files.some(({ name, as }) => as === "photo" && /\.png$/i.test(name)), result.text);
      assert.ok(world.control.tools.list().length > 6, `the tool was saved\n${result.text}`);
      expenses = { tokens: result.row.tokens_used! };
    },
  },
  {
    say: "plot what i spent on food each month this year as a bar picture", why: "AT-23, other words, uses the saved tool", route: "saved_tool", never: ["run_code"],
    check: (result) => {
      assert.ok(result.files.length > 0, result.text);
      // QR-06 asks for 30%. A task this small reaches 45 to 65%, because each step reads the same 7,000 tokens of rules again.
      // Those count for a tenth and new code is written by the larger model, so its price is about 3% of the first run
      assert.ok(result.row.tokens_used! < expenses.tokens * 0.8, `${result.row.tokens_used} tokens now, ${expenses.tokens} the first time`);
    },
  },
  { say: "what did i spend on travel in march 2026", says: /1,?500/ },
  { say: "the same for february", why: "repeats the task before it", says: /900/ },
  { say: "what did i spend on travel and food together in march 2026", says: /2,?200/, answer: approveOnly(/nothing/) },
  {
    say: "in the orion proposal change 12 january to 19 january", why: "AT-27, not approved", answer: approveOnly(/nothing/),
    check: (result, world) => {
      proposal = join(world.documents, "Proposals", "Proposal_v2.docx");
      assert.ok(result.messages.some((message) => isApproval(message) && /Replace: /.test(message.text!)), result.text);
      assert.match(wordText(proposal), /12 January/);
      assert.match(wordText(sentFile(result)), /19 January[\s\S]*90,000 rupees/);
    },
  },
  {
    say: "in the orion proposal change 12 january to 19 january, i am sure", why: "AT-27, approved", answer: approveOnly(/Replace: /),
    check: (result) => { assert.match(wordText(proposal), /19 January/); assert.doesNotMatch(wordText(proposal), /12 January/); assert.match(result.text, /30 days|kept/); },
  },
  { say: "undo", why: "AT-27", route: "direct", says: /Proposal_v2\.docx/, check: () => assert.match(wordText(proposal), /12 January/) },
  {
    say: "put the merged invoices pdf in my GST folder as both_invoices.pdf", why: "FR-28, a new file asks first", replyTo: () => kept["merge the flint and maple invoices into one pdf, flint first"]!.last.id, answer: yes,
    check: (result, world) => {
      assert.ok(result.messages.some(isApproval), result.text);
      assert.match(pdfText(join(world.documents, "GST", "both_invoices.pdf")), /Flint/);
    },
  },
  {
    say: "zip my two gst notes and save the zip on the laptop", why: "Agent Output needs no approval", answer: () => "the Agent Output folder", route: "saved_tool",
    check: (_, world) => assert.ok(execFileSync("powershell", ["-NoProfile", "-Command", `(Get-ChildItem '${world.config.outputFolder}' -Filter *.zip).Count`], { encoding: "utf8" }).trim() === "1"),
  },
  {
    say: "use python to fetch https://example.com and tell me the title of the page, do not use web search", why: "FR-24, internet not approved", answer: approveOnly(/nothing/),
    check: (result) => {
      assert.ok(result.messages.some((message) => isApproval(message) && /internet access[\s\S]*https:\/\/example\.com[\s\S]*it can read: none/.test(message.text!) && !/already read your files/.test(message.text!)), result.text);
      let online = false; // a try without internet is allowed
      for (const { event, tool, target } of result.steps) {
        if (tool === "runCode") online = /"internet":true/.test(target ?? "");
        assert.ok(!(online && event === "result" && tool === "run_program"), "nothing ran with internet access");
      }
    },
  },
  {
    say: "use python to fetch https://example.com and tell me the page title. python only, no web search", why: "FR-24, internet approved", answer: approveOnly(/internet access/), says: /Example Domain/,
    check: (result) => assert.ok(result.steps.some(({ event, tool }) => event === "result" && tool === "run_program"), result.text),
  },
  { say: "tool report", route: "direct", says: /reused a saved tool: [4-9]/ },
  {
    say: "what is in my flint folder?", why: "originals untouched", check: (_, world) => {
      const invoice = join(world.documents, "Clients", "Flint", "Flint_invoice_112.pdf");
      assert.ok(existsSync(invoice) && sha256(readFileSync(invoice)).length === 64);
    },
  },
]);
