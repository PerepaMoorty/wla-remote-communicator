import { z } from "zod";

const input = z.strictObject({
  type: z.enum(["string", "number", "boolean", "file", "file[]"]),
  description: z.string().max(300).optional(),
  enum: z.array(z.string()).max(30).optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  accept: z.array(z.string().regex(/^\.\w+$/)).optional(),
  min: z.number().int().min(0).optional(),
  optional: z.boolean().optional(),
});
/** What a saved tool declares about itself in tool.json (design section 6.1). */
export const manifestSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "use lower-case words joined by hyphens").max(50),
  version: z.number().int().positive().optional(), // the registry decides the version
  description: z.string().min(5).max(300),
  examples: z.array(z.string().max(200)).min(1).max(8),
  inputs: z.record(z.string().regex(/^[a-zA-Z]\w*$/), input),
  output: z.strictObject({ type: z.enum(["file", "files", "text"]), extension: z.string().regex(/^\.\w+$/).optional() }),
  internet: z.boolean(),
  builtFor: z.string().max(500),
});
export type ToolManifest = z.infer<typeof manifestSchema>;
