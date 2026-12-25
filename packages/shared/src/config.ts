import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";

const folder = z.string().refine(isAbsolute, "must be a full path");
const hours = z.number().int().positive();

export const configSchema = z.strictObject({
  marker: z.string().regex(/^[#&]\w+$/, "must be # or & followed by a word").default("&ai"),
  voiceKeyword: z.string().min(1).default("agent"),
  expiryHours: hours.default(72),
  replyTimeoutHours: hours.default(24),
  approvalHours: hours.default(24),
  checkInMinutes: z.number().positive().default(15),
  progressEveryMinutes: z.number().positive().default(5),
  maxResults: z.number().int().min(1).max(10).default(5),
  backupDays: z.number().int().positive().default(30),
  allowedRoots: z.array(folder).min(1),
  outputFolder: folder,
  securedPaths: z.array(folder).default([]),
  securedPatterns: z.array(z.string().min(1)).default([]),
  gmailAccounts: z.array(z.strictObject({ alias: z.string().regex(/^[\w-]+$/), address: z.email() })).default([]),
  allowedApps: z.array(z.strictObject({ name: z.string().min(1), path: folder })).default([]),
  runner: z.strictObject({
    minutes: z.number().positive().max(60).default(10),
    memoryGB: z.number().positive().max(12).default(4),
    diskGB: z.number().positive().max(20).default(2),
    fixAttempts: z.number().int().min(1).max(5).default(3),
  }).prefault({}),
  models: z.strictObject({
    main: z.string().default("claude-haiku-5-5"),
    coding: z.string().default("claude-sonnet-5-6"),
  }).prefault({}),
});

export type Config = z.infer<typeof configSchema>;

/** Reads the configuration and throws a readable error if anything is missing or wrong. */
export function loadConfig(file: string): Config {
  const result = configSchema.safeParse(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
  if (!result.success) throw new Error(`Invalid configuration in ${file}:\n${z.prettifyError(result.error)}`);
  return result.data;
}
