import { lookUp, reference } from "../expectations/file.js";
import { type Expectations } from "../expectations/schemas.js";
import { type Schema, tableId } from "../introspect/model.js";
import { type Proposal } from "./proposals.js";

/**
 * The two mistakes that tests of single rows miss most often, worked out from the file itself: giving a row away by changing
 * the column that ties it to a person, and adding a row in a person's own name. Used without a key, or when Claude fails.
 */
export function proposeByRule(file: Expectations, schema: Schema): Proposal[] {
  const out: Proposal[] = [];
  for (const [table, t] of Object.entries(file.tables)) {
    const keys = schema.tables.find((s) => tableId(s) === table)?.primaryKey ?? [];
    for (const [row, r] of Object.entries(t.rows)) {
      for (const [column, value] of Object.entries(r.values)) {
        const ref = reference(value);
        const from = ref === undefined ? undefined : lookUp(file, ref);
        if (!from || keys.includes(column)) continue;
        const role = file.personas[from.persona]?.role;
        const to = Object.keys(file.personas).find((p) => {
          const other = lookUp(file, `${p}.${from.claim}`);
          return p !== from.persona && file.personas[p]?.role === role && other && other.value !== from.value;
        });
        if (to !== undefined)
          out.push({
            kind: "updates",
            by: "rules",
            table,
            name: `give ${row} to ${to}`,
            why: `${column} ties the row to ${from.persona}. Can anyone change it to ${to}?`,
            test: { row, set: { [column]: `\${${to}.${from.claim}}` }, allow: [] },
          });
        if (Object.keys(t.inserts).length === 0)
          out.push({
            kind: "inserts",
            by: "rules",
            table,
            name: `new row as ${from.persona}`,
            why: `Only ${from.persona} should be able to add a row in their own name.`,
            test: { values: Object.fromEntries(Object.entries(r.values).filter(([c]) => !keys.includes(c))), allow: [from.persona] },
          });
      }
    }
  }
  return out.filter((p, i) => out.findIndex((q) => q.table === p.table && q.name === p.name) === i);
}
