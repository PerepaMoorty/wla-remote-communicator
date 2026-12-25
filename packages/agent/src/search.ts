import type { FileIndex } from "./indexer.ts";
import type { Worker } from "./worker.ts";

export type Query = {
  name?: string; // part of the file name, in any order, typos allowed
  text?: string; // words or a phrase inside the file
  picture?: string; // what a picture shows
  type?: string; // "pdf", ".docx", "picture", "spreadsheet"
  folder?: string; // a loose name such as "Downloads", or a full path
  from?: string; // days in India, such as 2026-03-31; both ends are included
  to?: string;
  limit?: number;
};
export type Match = {
  id: number;
  name: string;
  folder: string;
  modified: string; // India time, such as "2026-03-31 14:05"
  size: number;
  matchedBy: "exact name" | "name" | "text" | "picture";
  excerpt?: string;
};

type Row = { id: number; name: string; folder: string; type: string; size: number; modified: number };
type Hit = { matchedBy: Match["matchedBy"]; score: number; expression?: string };

const TYPES: [RegExp, string][] = [
  [/^(?:pictures?|photos?|images?|pics?|screenshots?)$/, "jpg jpeg png webp gif bmp tif tiff heic heif"],
  [/^(?:word|docs?|word doc(?:ument)?s?)$/, "docx doc docm rtf odt"],
  [/^documents?$/, "pdf docx doc docm rtf odt txt md"],
  [/^(?:excel|spreadsheets?|sheets?|workbooks?|xlsx?)$/, "xlsx xls xlsm xlsb csv ods"],
  [/^(?:powerpoint|presentations?|slides?|decks?|pptx?)$/, "pptx ppt pptm odp"],
  [/^(?:videos?|movies?|clips?)$/, "mp4 mkv mov avi webm wmv m4v 3gp"],
  [/^(?:audio|music|songs?|recordings?|voice notes?)$/, "mp3 m4a wav ogg opus flac aac wma"],
  [/^(?:zip|archives?|compressed)$/, "zip rar 7z tar gz"],
  [/^jpe?g$/, "jpg jpeg"],
];
// Words people add around a file name
const FILLER = new Set("the a an my our of for from in on and to with file files document documents named called".split(" "));

const INDIA = 5.5 * 3_600_000;

function startOfDay(day: string): number {
  const time = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day) {
    throw new Error(`"${day}" is not a date like 2026-03-31`);
  }
  return time - INDIA;
}
const indiaTime = (time: number) => new Date(time + INDIA).toISOString().slice(0, 16).replace("T", " ");

/** Words of a name in lower case without accents. "GST_Return-Mar.PDF" and "gstReturn mar pdf" give the same words. */
const words = (text: string): string[] =>
  text.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** True if one typo (two in long words) turns one word into the other. Swapped neighbours count as one. */
function similar(a: string, b: string): boolean {
  const longest = Math.max(a.length, b.length);
  const allowed = longest >= 7 ? 2 : longest >= 4 ? 1 : 0;
  // 2025 and 2026 are different years, not a typo
  if (Math.abs(a.length - b.length) > allowed || !allowed || /\d/.test(a + b)) return false;
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      let cost = Math.min(previous[j]! + 1, row[j - 1]! + 1, previous[j - 1]! + (same ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, beforePrevious[j - 2]! + 1);
      row.push(cost);
    }
    beforePrevious = previous;
    previous = row;
  }
  return previous[b.length]! <= allowed;
}

/** How well one asked word fits a list of words: 1 same, 0.9 part of it, 0.7 a typo, 0 not at all. */
function fit(asked: string, given: string[], joined: string): number {
  if (given.includes(asked)) return 1;
  if (asked.length >= 3 && joined.includes(asked)) return 0.9;
  if (given.some((word) => word.length >= 3 && asked.startsWith(word))) return 0.8;
  return given.some((word) => similar(asked, word)) ? 0.7 : 0;
}

function nameHits(rows: Row[], name: string): Map<number, Hit> {
  const all = words(name);
  const useful = all.filter((word) => !FILLER.has(word));
  const asked = [...new Set(useful.length ? useful : all)];
  const hits = new Map<number, Hit>();
  if (!asked.length) return hits;
  const exact = all.join(" ");
  const folders = new Map<string, string[]>();
  let best = 0;
  for (const row of rows) {
    const inName = words(row.name);
    const stem = words(row.type ? row.name.slice(0, -row.type.length) : row.name);
    if (exact === inName.join(" ") || exact === stem.join(" ")) {
      hits.set(row.id, { matchedBy: "exact name", score: 2 });
      continue;
    }
    const joined = inName.join("");
    const scores = asked.map((word) => fit(word, inName, joined));
    // A word that is missing from the name may be the folder's: "march invoice" is invoice.pdf in the folder March
    if (scores.includes(0)) {
      const inFolder = folders.get(row.folder) ?? words(row.folder);
      folders.set(row.folder, inFolder);
      asked.forEach((word, i) => (scores[i] ||= inFolder.includes(word) ? 0.6 : 0));
    }
    const score = scores.reduce((sum, one) => sum + one, 0) / asked.length;
    best = Math.max(best, score);
    hits.set(row.id, { matchedBy: "name", score });
  }
  // Keeps files that fit about as well as the best one, so one shared word does not fill the list
  for (const [id, hit] of hits) if (hit.score < Math.max(0.6, best - 0.2)) hits.delete(id);
  return hits;
}

function textHits(index: FileIndex, rows: Row[], text: string): Map<number, Hit> {
  // Each word is quoted, so nothing in the question can be read as search syntax
  const asked = [...new Set(words(text))].slice(0, 12).map((word) => `"${word}"`);
  const hits = new Map<number, Hit>();
  if (!asked.length) return hits;
  const allowed = new Set(rows.map((row) => row.id));
  const find = index.db.prepare("SELECT rowid AS id, rank FROM texts WHERE texts MATCH ? ORDER BY rank");
  const phrase = `"${words(text).join(" ")}"`;
  const allWords = asked.join(" AND ");
  // One wrong word in a longer phrase is common when it is quoted from memory
  const allButOne = asked.length < 4 ? null : asked.map((_, skip) => `(${asked.filter((_, i) => i !== skip).join(" AND ")})`).join(" OR ");
  for (const [score, expression] of [[1, phrase], [0.8, allWords], [0.6, allButOne]] as const) {
    if (!expression || (score === 0.6 && hits.size)) continue;
    const matches = find.all(expression) as { id: number; rank: number }[];
    for (const { id, rank } of matches) {
      // SQLite's rank is negative, and lowest for the file that uses the words most
      if (allowed.has(id) && !hits.has(id)) hits.set(id, { matchedBy: "text", score: score + 0.1 * (rank / matches[0]!.rank), expression });
    }
  }
  return hits;
}

// Below this, the picture does not show what was asked. Measured in tests/integration/pictures.test.ts.
const PICTURE_MATCH = 0.1;

async function pictureHits(index: FileIndex, worker: Worker, rows: Row[], description: string): Promise<Map<number, Hit>> {
  const wanted = await worker.textVector(description);
  const allowed = new Set(rows.map((row) => row.id));
  const hits = new Map<number, Hit>();
  for (const row of index.db.prepare("SELECT id, vector FROM files WHERE vector IS NOT NULL").iterate()) {
    const { id, vector } = row as { id: number; vector: Uint8Array };
    if (!allowed.has(id)) continue;
    const shown = new Float32Array(Uint8Array.from(vector).buffer);
    let score = 0; // both have length 1, so this is the cosine
    for (let i = 0; i < wanted.length; i++) score += wanted[i]! * shown[i]!;
    if (score >= PICTURE_MATCH) hits.set(id, { matchedBy: "picture", score });
  }
  return hits;
}

function excerpt(index: FileIndex, id: number, expression: string): string {
  const row = index.db.prepare("SELECT snippet(texts, 1, '', '', ' ... ', 24) AS excerpt FROM texts WHERE texts MATCH ? AND rowid = ?")
    .get(expression, id) as { excerpt: string };
  return row.excerpt.replace(/\s+/g, " ").trim();
}

/** The files in a folder with this loose name: the same words if there are any, otherwise part of a word or a typo. */
function inFolder(rows: Row[], folder: string): Row[] {
  const asked = words(folder.replace(/\bfolder\b/gi, ""));
  const fits = new Map<string, number>();
  for (const row of rows) {
    if (fits.has(row.folder)) continue;
    const given = words(row.folder);
    fits.set(row.folder, Math.min(...asked.map((word) => fit(word, given, given.join("")))));
  }
  const best = Math.max(0, ...fits.values());
  return best ? rows.filter((row) => fits.get(row.folder) === best) : [];
}

const RANK = ["exact name", "name", "text", "picture"];

/** Finds files. Type, folder and dates are strict; the best match comes first, and newer files first among equals. */
export async function search(index: FileIndex, worker: Worker, query: Query): Promise<{ matches: Match[]; total: number }> {
  const from = query.from ? startOfDay(query.from) : 0;
  const to = query.to ? startOfDay(query.to) + 86_400_000 : Number.MAX_SAFE_INTEGER;
  // shortcut: compares every name, about 1.5 seconds per 100,000 files; use an index of name parts beyond that
  let rows = index.db.prepare("SELECT id, name, folder, type, size, modified FROM files WHERE modified >= ? AND modified < ?")
    .all(from, to) as Row[];
  if (query.type?.trim()) {
    const type = query.type.trim().toLowerCase().replace(/^\*?\./, "").replace(/ files?$/, "");
    const types = new Set((TYPES.find(([name]) => name.test(type))?.[1] ?? type).split(" ").map((one) => `.${one}`));
    rows = rows.filter((row) => types.has(row.type));
  }
  if (query.folder?.trim()) rows = inFolder(rows, query.folder);

  const found: Map<number, Hit>[] = [];
  if (query.name?.trim()) found.push(nameHits(rows, query.name));
  if (query.text?.trim()) found.push(textHits(index, rows, query.text));
  if (query.picture?.trim()) found.push(await pictureHits(index, worker, rows, query.picture));
  // Files that fit every part of the question; if there are none, those that fit any part
  const inAll = rows.filter((row) => found.every((hits) => hits.has(row.id)));
  // Not even the number of matches may show that a secured file exists
  const candidates = index.keepAllowed(inAll.length ? inAll : rows.filter((row) => found.some((hits) => hits.has(row.id))))
    .map((row) => ({ row, hit: found.map((hits) => hits.get(row.id)).find(Boolean) ?? { matchedBy: "name" as const, score: 0 } }))
    .sort((a, b) =>
      RANK.indexOf(a.hit.matchedBy) - RANK.indexOf(b.hit.matchedBy) ||
      Math.round((b.hit.score - a.hit.score) * 100) || b.row.modified - a.row.modified);

  const matches = candidates.slice(0, query.limit ?? 5).map(({ row, hit }) => ({
    id: row.id, name: row.name, folder: row.folder, modified: indiaTime(row.modified), size: row.size,
    matchedBy: hit.matchedBy, ...(hit.expression ? { excerpt: excerpt(index, row.id, hit.expression) } : {}),
  }));
  return { matches, total: candidates.length };
}
