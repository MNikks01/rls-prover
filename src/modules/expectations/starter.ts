import { reachedBy } from "../introspect/access.js";
import { type Schema, tableId } from "../introspect/model.js";
import { plain } from "../../lib/text.js";

/**
 * Personas and one empty entry per table that a role can reach. It says nothing about who may do what: guessing that from
 * the policies would only test that they do what they do.
 */
export function starterFile(schema: Schema, schemas: string[]): string {
  const supabase = schema.roles.some((r) => r.name === "authenticated");
  const personas = supabase
    ? [
        "  anon: { role: anon }",
        '  alice: { role: authenticated, claims: { sub: "a11ce000-0000-4000-8000-000000000001" } }',
        '  bob: { role: authenticated, claims: { sub: "b0b00000-0000-4000-8000-000000000002" } }',
      ]
    : schema.roles.map((r) => `  ${JSON.stringify(r.name)}: { role: ${JSON.stringify(r.name)} }`);
  const held = schema.roles.filter((r) => !r.bypass);
  const tables = schema.tables
    .filter((t) => reachedBy(t, held).length > 0)
    .flatMap((t) => [
      `  ${JSON.stringify(tableId(t))}:`,
      ...t.columns
        .filter((c) => c.assignable || t.primaryKey.includes(c.name))
        .map(
          (c) =>
            `    # ${plain(c.name)}: ${plain(c.type)}${t.primaryKey.includes(c.name) || (c.notNull && !c.hasDefault) ? " (needed)" : ""}`,
        ),
      "    rows: {}",
    ]);
  return `# Who may do what. rls-prover tries every command as every persona, so anyone you do not list is tested as denied.
version: 1
schemas: ${JSON.stringify(schemas)}
personas:
${personas.join("\n")}
# Rows that your tables point at, added before everything else.
seed: []${supabase ? '\n# seed:\n#   - { table: auth.users, values: { id: "${alice.sub}", email: alice@example.com } }' : ""}
# An entry looks like this:
#   public.notes:
#     rows:
#       alice's note: { values: { id: 1, owner_id: "\${alice.sub}" }, select: [alice], update: [alice], delete: [alice] }
#     inserts:
#       note as alice: { values: { owner_id: "\${alice.sub}" }, allow: [alice] }
#     updates:
#       give it to bob: { row: alice's note, set: { owner_id: "\${bob.sub}" }, allow: [] }
tables:${tables.length > 0 ? `\n${tables.join("\n")}` : " {}"}
`;
}
