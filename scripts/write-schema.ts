// Writes config/config.schema.json from the rules in packages/shared/src/config.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { configSchema } from "@wla/shared";
import { z } from "zod";

const file = join(import.meta.dirname, "..", "config", "config.schema.json");
writeFileSync(file, JSON.stringify(z.toJSONSchema(configSchema, { io: "input" }), null, 2) + "\n");
