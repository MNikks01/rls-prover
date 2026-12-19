import { z } from "zod";
import { RULES } from "../introspect/findings.js";

const Name = z.string().regex(/^[\w.@' -]{1,80}$/, "use letters, digits, spaces and . _ - @ ', up to 80");
/** schema.table, split at the first dot. */
const TableName = z.string().regex(/^[^.]+\..+$/, "must be schema.table");
/** One row's columns. Objects and arrays are sent as JSON; "${alice.sub}" is replaced with that claim. */
const Values = z.record(z.string(), z.json());
const Allowed = z.array(Name);

const PersonaSchema = z.strictObject({
  role: z.string().min(1),
  /** What request.jwt.claims holds for this person. */
  claims: z.record(z.string(), z.json()).default({}),
  /** Other settings the policies read, such as app.tenant_id. Built-in settings have no dot, so they cannot be changed here. */
  settings: z.record(z.string().regex(/^[a-z_]\w*(\.[a-z_]\w*)+$/i, "must look like app.tenant_id"), z.string()).default({}),
});
/** A command that is left out means nobody may do it, so forgetting one fails loudly instead of passing. */
export const RowSchema = z.strictObject({
  values: Values,
  select: Allowed.default([]),
  update: Allowed.default([]),
  delete: Allowed.default([]),
});
export const InsertSchema = z.strictObject({ values: Values, allow: Allowed });
export const UpdateSchema = z.strictObject({
  row: Name,
  set: Values.refine((v) => Object.keys(v).length > 0, "names no column"),
  allow: Allowed,
});

const TableSchema = z.strictObject({
  rows: z.record(Name, RowSchema).default({}),
  inserts: z.record(Name, InsertSchema).default({}),
  updates: z.record(Name, UpdateSchema).default({}),
});

export const FileSchema = z
  .strictObject({
    version: z.literal(1),
    schemas: z.array(z.string().min(1)).min(1).default(["public"]),
    personas: z.record(Name, PersonaSchema).refine((p) => Object.keys(p).length > 0, "name at least one persona"),
    /** Rows that the tables under test point at, such as auth.users. Added first, in this order. */
    seed: z.array(z.strictObject({ table: TableName, values: Values })).default([]),
    tables: z.record(TableName, TableSchema).default({}),
    /** Findings that are meant to be there, each with its reason. */
    ignore: z.array(z.strictObject({ rule: z.enum(RULES), object: z.string().min(1), reason: z.string().min(1) })).default([]),
  })
  .superRefine((file, ctx) => {
    for (const [table, t] of Object.entries(file.tables)) {
      const known = (names: string[], path: string[]) => {
        for (const n of names)
          if (!Object.hasOwn(file.personas, n))
            ctx.addIssue({ code: "custom", path: ["tables", table, ...path], message: `"${n}" is not one of the personas` });
      };
      for (const [n, r] of Object.entries(t.rows)) known([...r.select, ...r.update, ...r.delete], ["rows", n]);
      for (const [n, i] of Object.entries(t.inserts)) known(i.allow, ["inserts", n]);
      for (const [n, u] of Object.entries(t.updates)) {
        known(u.allow, ["updates", n]);
        if (!Object.hasOwn(t.rows, u.row))
          ctx.addIssue({ code: "custom", path: ["tables", table, "updates", n], message: `"${u.row}" is not one of the table's rows` });
      }
    }
  });
export type Expectations = z.infer<typeof FileSchema>;
export type Persona = z.infer<typeof PersonaSchema>;
export type RowValues = z.infer<typeof Values>;
export type Json = RowValues[string];
