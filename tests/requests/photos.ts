import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CACHE } from "../integration/index-helpers.ts";

/** Copies downloaded CC0 photos (see pictures.test.ts, which downloads them) under new names. */
export function addPhotos(documents: string, photos: Record<string, string>): void {
  const folder = join(CACHE, "wla-photos");
  mkdirSync(join(documents, "Photos"), { recursive: true });
  for (const [name, source] of Object.entries(photos)) copyFileSync(join(folder, readdirSync(folder).find((file) => file.startsWith(source))!), join(documents, "Photos", name));
}
