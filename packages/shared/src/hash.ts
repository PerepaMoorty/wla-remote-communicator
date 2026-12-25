import { createHash } from "node:crypto";
import { createReadStream, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pipeline } from "node:stream/promises";

export const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** One hash for every file name and content in a folder, so any added, removed or changed file is noticed. `skip` names folders directly inside it. */
export async function hashFolder(folder: string, skip: string[] = []): Promise<string> {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({ path, name: relative(folder, path).replaceAll("\\", "/") }))
    .filter(({ name }) => !skip.includes(name.split("/")[0]!))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const hash = createHash("sha256");
  for (const { path, name } of files) hash.update(`${name}\0${await hashFile(path)}\n`);
  return hash.digest("hex");
}

/** JSON with sorted keys, so the same action always gives the same hash. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item);
}
