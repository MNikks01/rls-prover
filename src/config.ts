import { z } from "zod";
import { UsageError } from "./lib/errors.js";

const ConfigSchema = z.object({
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, "must start with postgres:// or postgresql://"),
  DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
  /** Server-side cap per SQL statement: a policy that calls something slow fails its test instead of hanging the run. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(600_000).default(10_000),
  /** A test that waits for someone else's lock gives up after this. */
  DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(3_000),
  /** Hard deadline for the whole command. */
  RUN_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(300_000),
  /** Optional: with a key, Claude proposes edge cases from the schema; without one, fixed rules do. */
  ANTHROPIC_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default("claude-opus-5-5"),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(120_000),
  /** GitHub Actions sets this to the file that becomes the job summary. */
  GITHUB_STEP_SUMMARY: z.string().optional(),
});
export type Config = z.infer<typeof ConfigSchema>;

/** Empty variables count as unset, which is how Compose and Actions pass a value nobody gave. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = ConfigSchema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!parsed.success) throw new UsageError(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
