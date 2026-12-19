import { type Command, type Policy, type Role, type Schema, type Table, COMMANDS, tableId } from "./model.js";

/**
 * none: no GRANT, so Postgres refuses. blocked: RLS is on and no policy lets anything through.
 * policy: the policies decide row by row. open: every row. bypass: every row, because the role is not held to policies.
 */
export type Cell = "none" | "blocked" | "policy" | "open" | "bypass";

/** True only for conditions that cannot depend on the row or the user: true, or a literal compared with itself. */
export function alwaysTrue(expr: string | null): boolean {
  if (expr === null) return false;
  const e = expr.trim().replace(/^\((.*)\)$/s, "$1");
  if (e === "true") return true;
  const same = /^('(?:[^']|'')*'|-?\d+(?:\.\d+)?)(?:::[a-z ]+)? = ('(?:[^']|'')*'|-?\d+(?:\.\d+)?)(?:::[a-z ]+)?$/.exec(e);
  return same !== null && same[1] === same[2];
}

export const applies = (p: Policy, role: string, command: Command): boolean =>
  p.roles.includes(role) && (p.command === null || p.command === command);

/** The condition that picks a command's rows. INSERT has no existing row, so its check is what counts. */
const gate = (p: Policy, command: Command): string | null => (command === "insert" ? (p.check ?? p.using) : p.using);

export const heldToPolicies = (table: Table, role: Role): boolean =>
  table.rls && !role.bypass && !table.access.some((a) => a.role === role.name && a.owns);

export function cell(table: Table, role: Role, command: Command): Cell {
  const access = table.access.find((a) => a.role === role.name);
  if (!access?.granted[command]) return "none";
  if (!table.rls) return "open";
  if (!heldToPolicies(table, role)) return "bypass";
  const policies = table.policies.filter((p) => applies(p, role.name, command));
  const permissive = policies.filter((p) => p.permissive);
  if (permissive.length === 0) return "blocked";
  return permissive.length === policies.length && permissive.some((p) => alwaysTrue(gate(p, command))) ? "open" : "policy";
}

export interface MatrixRow {
  table: string;
  role: string;
  cells: Record<Command, Cell>;
}

export const matrix = (schema: Schema): MatrixRow[] =>
  schema.tables.flatMap((t) =>
    schema.roles.map((r) => ({
      table: tableId(t),
      role: r.name,
      cells: { select: cell(t, r, "select"), insert: cell(t, r, "insert"), update: cell(t, r, "update"), delete: cell(t, r, "delete") },
    })),
  );

/** Roles that get anywhere at all, even if only to be told that no row matches. */
export const reachedBy = (table: Table, roles: Role[]): string[] =>
  roles.filter((r) => COMMANDS.some((c) => cell(table, r, c) !== "none")).map((r) => r.name);
