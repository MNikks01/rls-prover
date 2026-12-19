import { alwaysTrue, applies, cell, reachedBy } from "./access.js";
import { type Command, type Schema, tableId } from "./model.js";

export const RULES = [
  "rls-off",
  "policies-without-rls",
  "owner-bypass",
  "open-write",
  "open-read",
  "unchecked-update",
  "user-metadata",
  "view-bypass",
  "no-policy",
  "truncate",
] as const;
export type Rule = (typeof RULES)[number];

export interface Finding {
  rule: Rule;
  severity: "error" | "warning";
  object: string;
  message: string;
  fix: string;
}

/** Facts read from the catalog, not guesses: each one holds whatever the rows are. */
export function findings(schema: Schema): Finding[] {
  const out: Finding[] = [];
  const add = (severity: Finding["severity"], rule: Rule, object: string, message: string, fix: string) =>
    out.push({ rule, severity, object, message, fix });
  const held = schema.roles.filter((r) => !r.bypass);
  const truncaters = new Map<string, number>();

  for (const t of schema.tables) {
    const object = tableId(t);
    const reaching = reachedBy(t, held).join(", ");
    const enable = `alter table ${object} enable row level security;`;

    if (!t.rls) {
      if (t.policies.length > 0)
        add("error", "policies-without-rls", object, "has policies, but row level security is off, so nothing applies them", enable);
      else if (reaching)
        add("error", "rls-off", object, `row level security is off, so ${reaching} can use every row their grants allow`, enable);
      continue;
    }

    const owners = held.filter((r) => t.access.some((a) => a.role === r.name && a.owns)).map((r) => r.name);
    if (owners.length > 0)
      add(
        "error",
        "owner-bypass",
        object,
        `${owners.join(", ")} owns the table, and owners are not held to policies`,
        `alter table ${object} force row level security; or connect as a role that does not own it`,
      );

    if (t.policies.length === 0 && reaching)
      add(
        "warning",
        "no-policy",
        object,
        `row level security is on without any policy, so ${reaching} can see no row and write none`,
        "add a policy, or revoke the grants if the table is meant to be closed",
      );

    const open = (commands: Command[]) =>
      held.flatMap((r) => commands.filter((c) => cell(t, r, c) === "open").map((c) => `${r.name} ${c}`)).join(", ");
    const writes = open(["insert", "update", "delete"]);
    const reads = open(["select"]);
    if (writes)
      add(
        "error",
        "open-write",
        object,
        `a policy that is always true allows every row: ${writes}`,
        "replace the always-true condition with one that names the user or team",
      );
    if (reads)
      add(
        "warning",
        "open-read",
        object,
        `a policy that is always true shows every row: ${reads}`,
        "fine for public data: list it under ignore with the reason. Otherwise narrow the condition",
      );

    for (const p of t.policies) {
      const updaters = held.filter((r) => applies(p, r.name, "update") && cell(t, r, "update") === "policy").map((r) => r.name);
      const narrowed = t.policies.some((q) => !q.permissive && updaters.some((r) => applies(q, r, "update")));
      if (p.permissive && updaters.length > 0 && !narrowed && alwaysTrue(p.check))
        add(
          "error",
          "unchecked-update",
          object,
          `policy "${p.name}" limits which rows ${updaters.join(", ")} can update, but WITH CHECK (true) accepts any new values, such as another owner`,
          "remove WITH CHECK so that USING also checks the new row, or write the check you mean",
        );
      if (held.some((r) => p.roles.includes(r.name)) && /user_metadata/.test(`${p.using ?? ""} ${p.check ?? ""}`))
        add(
          "error",
          "user-metadata",
          object,
          `policy "${p.name}" trusts user_metadata, which Supabase users can edit themselves`,
          "use app_metadata, or a table that only the server writes",
        );
    }

    for (const a of t.access)
      if (a.truncate && held.some((r) => r.name === a.role)) truncaters.set(a.role, (truncaters.get(a.role) ?? 0) + 1);
  }

  for (const v of schema.views) {
    const readers = v.readers.filter((r) => held.some((h) => h.name === r)).join(", ");
    if (!readers || v.bypasses.length === 0) continue;
    const tables = v.bypasses.join(", ");
    if (v.materialized)
      add(
        "error",
        "view-bypass",
        tableId(v),
        `materialized view holds a copy of ${tables}, and no policy filters it for ${readers}`,
        `revoke select on ${tableId(v)} from ${readers};`,
      );
    else
      add(
        "error",
        "view-bypass",
        tableId(v),
        `view reads ${tables} with an owner's rights, so the policies do not apply to ${readers}`,
        v.invoker ? "set security_invoker on the views it reads from" : `alter view ${tableId(v)} set (security_invoker = true);`,
      );
  }

  for (const [role, n] of truncaters)
    add(
      "warning",
      "truncate",
      role,
      `can TRUNCATE ${n === 1 ? "a table" : `${n} tables`} with row level security, and no policy ever applies to TRUNCATE`,
      `revoke truncate on those tables from ${role};`,
    );
  return out;
}
