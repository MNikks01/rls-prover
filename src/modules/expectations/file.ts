import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { z } from "zod";
import { UsageError, errorMessage } from "../../lib/errors.js";
import { type Expectations, type Json, type RowValues, FileSchema } from "./schemas.js";

const MAX_CHARACTERS = 5_000_000;

export function readText(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new UsageError(`Could not read ${path}: ${errorMessage(err)}`);
  }
  if (text.length > MAX_CHARACTERS) throw new UsageError(`${path} is larger than 5 MB`);
  return text;
}

export function parseYaml<T>(text: string, path: string, schema: z.ZodType<T>): T {
  const doc = parseDocument(text);
  if (doc.errors[0]) throw new UsageError(`${path} is not valid YAML: ${doc.errors[0].message}`);
  let value: unknown;
  try {
    // Throws when aliases multiply out of hand.
    value = doc.toJS({ maxAliasCount: 1000 });
  } catch (err) {
    throw new UsageError(`${path}: ${errorMessage(err)}`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    // For a bad key, zod keeps the reason one level down.
    const issues = parsed.error.issues.flatMap((i) => (i.code === "invalid_key" ? i.issues.map((j) => ({ ...j, path: i.path })) : [i]));
    throw new UsageError(`${path} has mistakes:\n${z.prettifyError({ issues })}`);
  }
  return parsed.data;
}

/** "${alice.sub}" stays as written here; resolveReferences fills it in. */
export const parseExpectations = (text: string, path: string): Expectations => parseYaml(text, path, FileSchema);

export const reference = (value: Json): string | undefined => (typeof value === "string" ? /^\$\{([^}]+)\}$/.exec(value)?.[1] : undefined);

/** Looks up persona.claim, where the claim may be nested: alice.app_metadata.team. */
export function lookUp(file: Expectations, ref: string): { persona: string; claim: string; value: Json } | undefined {
  // A persona's name may hold dots itself, so the longest name that fits wins.
  const persona = Object.keys(file.personas)
    .filter((p) => ref.startsWith(`${p}.`))
    .sort((a, b) => b.length - a.length)[0];
  if (persona === undefined) return undefined;
  const claim = ref.slice(persona.length + 1);
  let at: Json | undefined = file.personas[persona]?.claims;
  for (const key of claim.split(".")) {
    if (at === null || typeof at !== "object" || Array.isArray(at) || !Object.hasOwn(at, key)) return undefined;
    at = at[key];
  }
  return at === undefined ? undefined : { persona, claim, value: at };
}

/** Puts the claims in place of their references. */
export function resolveReferences(file: Expectations): Expectations {
  const fill = (values: RowValues, where: string): RowValues =>
    Object.fromEntries(
      Object.entries(values).map(([column, v]) => {
        const ref = reference(v);
        if (ref === undefined) return [column, v];
        const found = lookUp(file, ref);
        if (!found) throw new UsageError(`${where}: no persona has the claim \${${ref}}`);
        return [column, found.value];
      }),
    );
  const each = <T>(entries: Record<string, T>, change: (value: T, name: string) => T): Record<string, T> =>
    Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, change(value, name)]));
  return {
    ...file,
    seed: file.seed.map((s, i) => ({ ...s, values: fill(s.values, `seed ${i + 1}`) })),
    tables: each(file.tables, (t, table) => ({
      rows: each(t.rows, (r, n) => ({ ...r, values: fill(r.values, `${table} ${n}`) })),
      inserts: each(t.inserts, (r, n) => ({ ...r, values: fill(r.values, `${table} ${n}`) })),
      updates: each(t.updates, (u, n) => ({ ...u, set: fill(u.set, `${table} ${n}`) })),
    })),
  };
}
