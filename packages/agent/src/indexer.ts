import { existsSync, lstatSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isInside, pathRules, removeSecrets, type Config } from "@wla/shared";
import { FileLocked, WorkerUnavailable, type Worker } from "./worker.ts";

export type FileIndex = {
  /** Fast: finds added, changed and removed files by name, size and date. Contents are read by indexContents. */
  scanNames(): Promise<{ added: number; changed: number; removed: number }>;
  /** Reads the text and pictures of new or changed files, newest first. Finished files are saved as it goes. */
  indexContents(options?: { shouldPause?: () => boolean; limit?: number }): Promise<{ done: number; left: number }>;
  /** Checks again that the file exists and is not secured. Use this before every use of a path from the index. */
  file(id: number): { id: number; path: string } | null;
  /** The same check for many files at once, for counting. Each folder is resolved only once, which is 10 times faster. */
  keepAllowed<T extends { folder: string; name: string }>(files: T[]): T[];
  db: DatabaseSync;
  close(): void;
};

const list = (names: string) => new Set(names.split(" ").map((name) => `.${name}`));
export const PICTURES = list("jpg jpeg png webp gif bmp tif tiff");
const DOCUMENTS = list(
  "pdf docx docm xlsx xlsm pptx pptm txt md csv tsv log json jsonl xml yaml yml toml ini cfg conf html htm css scss " +
  "js mjs cjs ts tsx jsx py ipynb java kt c h cpp hpp cs go rs rb php swift sql r m sh bat cmd ps1 tex srt vtt ics vcf",
);
const SKIPPED_FOLDERS = new Set("node_modules .git .svn .hg .venv venv __pycache__ .cache .tox .gradle .idea .vs".split(" "));
// Shortcuts could show the name of a secured file. The others are Windows' and Office's own helper files.
const SKIPPED_FILES = /^(?:~\$.*|\._.*|desktop\.ini|thumbs\.db|.*\.(?:lnk|url|tmp|crdownload|part))$/i;

const SCHEMA = `
  PRAGMA secure_delete = ON; -- text of a file that became secured must not stay behind in the database file
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- never reused, so an old ID cannot point to another file
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    folder TEXT NOT NULL,
    type TEXT NOT NULL,          -- extension in lower case, with the dot
    size INTEGER NOT NULL,
    modified INTEGER NOT NULL,   -- milliseconds since 1970
    tries INTEGER NOT NULL,      -- how many more times to try reading the contents; 0 when finished
    vector BLOB                  -- what a picture shows
  );
  CREATE INDEX IF NOT EXISTS files_to_read ON files (tries DESC, modified DESC) WHERE tries > 0;
  CREATE VIRTUAL TABLE IF NOT EXISTS texts USING fts5 (name, text, tokenize = 'porter unicode61 remove_diacritics 2');
  INSERT INTO texts (texts, rank) VALUES ('secure-delete', 1);
`;

type Found = { path: string; size: number; modified: number };

export function openIndex(options: { file: string; config: Config; worker: Worker }): FileIndex {
  const { config, worker } = options;
  const rules = pathRules(config);
  const db = new DatabaseSync(options.file);
  db.exec(SCHEMA);

  const insert = db.prepare("INSERT INTO files (path, name, folder, type, size, modified, tries) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const change = db.prepare("UPDATE files SET size = ?, modified = ?, tries = ?, vector = NULL WHERE id = ?");
  const remove = db.prepare("DELETE FROM files WHERE id = ?");
  const removeText = db.prepare("DELETE FROM texts WHERE rowid = ?");
  const addText = db.prepare("INSERT INTO texts (rowid, name, text) VALUES (?, ?, ?)");
  const getPath = db.prepare("SELECT path FROM files WHERE id = ?");
  const setTries = db.prepare("UPDATE files SET tries = ? WHERE id = ?");
  const finish = db.prepare("UPDATE files SET tries = 0, vector = ? WHERE id = ? AND size = ? AND modified = ?");

  function transaction(work: () => void) {
    db.exec("BEGIN");
    try {
      work();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async function* walk(folder: string): AsyncGenerator<Found> {
    const checked = rules.check(folder);
    if ("refused" in checked) return;
    // A folder that cannot be opened is treated as gone, because it may just have been secured
    const entries = await readdir(checked.path, { withFileTypes: true }).catch(() => []);
    const allowed = entries.filter((entry) => !rules.isSecured(join(checked.path, entry.name)));
    // Links and junctions are neither files nor folders here: they are not followed, whatever they point to
    const files = allowed.filter((entry) => entry.isFile() && !SKIPPED_FILES.test(entry.name));
    yield* (await Promise.all(files.map(async ({ name }) => {
      const path = join(checked.path, name);
      const info = await stat(path).catch(() => null);
      return info ? [{ path, size: info.size, modified: Math.trunc(info.mtimeMs) }] : [];
    }))).flat();
    for (const entry of allowed) {
      if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name.toLowerCase())) yield* walk(join(checked.path, entry.name));
    }
  }

  function save(found: Found[], known: Map<string, { id: number; size: number; modified: number }>, count: { added: number; changed: number }) {
    transaction(() => {
      for (const { path, size, modified } of found) {
        const type = extname(path).toLowerCase();
        const tries = PICTURES.has(type) || DOCUMENTS.has(type) ? 3 : 0;
        const old = known.get(path);
        known.delete(path);
        if (!old) {
          insert.run(path, basename(path), dirname(path), type, size, modified, tries);
          count.added++;
        } else if (old.size !== size || old.modified !== modified) {
          change.run(size, modified, tries, old.id);
          removeText.run(old.id);
          count.changed++;
        }
      }
    });
  }

  /** The text to search and the picture vector of one file. */
  async function readContents(path: string): Promise<{ text?: string; vector?: Float32Array | null }> {
    const info = statSync(path);
    // An online-only OneDrive file takes no disk space. Reading it would download it, so it is found by name only.
    if (info.blocks === 0 && info.size > 4096) return {};
    if (PICTURES.has(extname(path).toLowerCase())) return { vector: (await worker.pictureVectors([path]))[0] };
    const text = (await worker.extractText(path))?.text;
    return text ? { text: removeSecrets(text).text } : {};
  }

  const index: FileIndex = {
    db,

    async scanNames() {
      const known = new Map(
        (db.prepare("SELECT id, path, size, modified FROM files").all() as { id: number; path: string; size: number; modified: number }[])
          .map(({ path, ...rest }) => [path, rest]));
      const count = { added: 0, changed: 0 };
      const roots = [...new Set([...config.allowedRoots, config.outputFolder].flatMap((root) => {
        const checked = rules.check(root);
        return "path" in checked ? [checked.path] : [];
      }))];
      let batch: Found[] = [];
      for (const root of roots.filter((one) => !roots.some((other) => other !== one && isInside(one, other)))) {
        for await (const found of walk(root)) {
          if (batch.push(found) < 200) continue;
          save(batch, known, count);
          batch = [];
        }
      }
      save(batch, known, count);
      const gone = [...known.values()];
      for (let start = 0; start < gone.length; start += 200) {
        transaction(() => {
          for (const { id } of gone.slice(start, start + 200)) {
            removeText.run(id);
            remove.run(id);
          }
        });
      }
      return { ...count, removed: gone.length };
    },

    async indexContents({ shouldPause = () => false, limit = -1 } = {}) {
      const rows = db.prepare("SELECT id, name, size, modified, tries FROM files WHERE tries > 0 ORDER BY tries DESC, modified DESC LIMIT ?")
        .all(limit) as { id: number; name: string; size: number; modified: number; tries: number }[];
      let done = 0;
      for (const { id, name, size, modified, tries } of rows) {
        if (shouldPause()) break;
        let contents: Awaited<ReturnType<typeof readContents>> = {};
        try {
          const path = index.file(id)?.path;
          if (!path) throw new FileLocked("gone or secured"); // the next scan removes it
          contents = await readContents(path);
        } catch (error) {
          if (error instanceof WorkerUnavailable) throw error;
          if (error instanceof FileLocked) {
            setTries.run(tries - 1, id);
            continue;
          }
          // A broken or hostile file: it can still be found by name
        }
        transaction(() => {
          // No change if the file was removed or changed in the meantime; it is then still waiting to be read
          if (finish.run(contents.vector ?? null, id, size, modified).changes && contents.text) addText.run(id, name, contents.text);
        });
        done++;
      }
      const { left } = db.prepare("SELECT count(*) AS left FROM files WHERE tries > 0").get() as { left: number };
      return { done, left };
    },

    file(id) {
      const row = getPath.get(id) as { path: string } | undefined;
      const checked = row && rules.check(row.path);
      if (!checked || "refused" in checked || !existsSync(checked.path)) return null;
      return { id, path: checked.path };
    },

    keepAllowed(files) {
      const folders = new Map<string, boolean>();
      return files.filter(({ folder, name }) => {
        if (!folders.has(folder)) {
          const checked = rules.check(folder);
          folders.set(folder, "path" in checked && checked.path === folder); // not replaced by a link
        }
        const path = join(folder, name);
        return folders.get(folder) && !rules.isSecured(path) && lstatSync(path, { throwIfNoEntry: false })?.isFile();
      });
    },

    close: () => db.close(),
  };
  return index;
}
