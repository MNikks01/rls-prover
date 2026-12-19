import { type Command } from "../introspect/model.js";
import { type Expectations, type RowValues } from "./schemas.js";

export interface TestCase {
  table: string;
  /** The row, insert or update in the file that the test comes from. */
  target: string;
  persona: string;
  command: Command;
  /** Whether the file says this persona may do it. */
  allow: boolean;
  /** The row that a select, update or delete goes for. */
  row?: string;
  /** The new row of an insert, or the new values of an update. */
  values?: RowValues;
}

/** Every persona tries everything the file lists, so whoever is not allowed is tested as denied. */
export function generateTests(file: Expectations): TestCase[] {
  const personas = Object.keys(file.personas);
  return Object.entries(file.tables).flatMap(([table, t]) => [
    ...Object.entries(t.rows).flatMap(([row, r]) =>
      (["select", "update", "delete"] as const).flatMap((command) =>
        personas.map((persona): TestCase => ({ table, target: row, row, persona, command, allow: r[command].includes(persona) })),
      ),
    ),
    ...Object.entries(t.inserts).flatMap(([target, { values, allow }]) =>
      personas.map((persona): TestCase => ({ table, target, persona, command: "insert", allow: allow.includes(persona), values })),
    ),
    ...Object.entries(t.updates).flatMap(([target, { row, set, allow }]) =>
      personas.map((persona): TestCase => ({
        table,
        target,
        row,
        persona,
        command: "update",
        allow: allow.includes(persona),
        values: set,
      })),
    ),
  ]);
}
