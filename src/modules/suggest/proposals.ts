import { existsSync, writeFileSync } from "node:fs";
import { parseDocument, stringify } from "yaml";
import { z } from "zod";
import { UsageError } from "../../lib/errors.js";
import { parseExpectations, parseYaml, readText, resolveReferences } from "../expectations/file.js";
import { type Expectations, InsertSchema, RowSchema, UpdateSchema } from "../expectations/schemas.js";

const Common = { name: z.string(), table: z.string(), why: z.string(), by: z.enum(["claude", "rules"]) };
export const ProposalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("rows"), ...Common, test: RowSchema }),
  z.strictObject({ kind: z.literal("inserts"), ...Common, test: InsertSchema }),
  z.strictObject({ kind: z.literal("updates"), ...Common, test: UpdateSchema }),
]);
export type Proposal = z.infer<typeof ProposalSchema>;
const ProposalFile = z.strictObject({ version: z.literal(1), proposals: z.record(z.string(), ProposalSchema) });

const HEADER = `# Proposed by rls-prover suggest. Nothing here is tested or counts as a rule until you accept it:
#   rls-prover accept <id> [<id> ...]
# Check "allow" first: it is a guess about what you want, and only you know that.
`;

export const proposalPath = (file: string): string => file.replace(/\.ya?ml$/, "") + ".proposals.yml";

export const readProposals = (path: string): Record<string, Proposal> =>
  existsSync(path) ? parseYaml(readText(path), path, ProposalFile).proposals : {};

export const writeProposals = (path: string, proposals: Record<string, Proposal>): void =>
  writeFileSync(path, HEADER + stringify({ version: 1, proposals }, { lineWidth: 0 }));

/** The file's text with the proposal added. Comments and layout stay. Throws if the result would not be a valid file. */
export function addToFile(text: string, path: string, p: Proposal): string {
  const doc = parseDocument(text);
  const at = ["tables", p.table, p.kind, p.name];
  if (doc.hasIn(at)) throw new UsageError(`${path} already has ${p.table} ${p.kind} "${p.name}"`);
  // A key written with nothing after it ("rows:") holds null, which cannot take entries.
  for (let depth = 1; depth < at.length; depth++)
    if (doc.hasIn(at.slice(0, depth)) && doc.getIn(at.slice(0, depth)) === null) doc.setIn(at.slice(0, depth), doc.createNode({}));
  doc.setIn(at, doc.createNode(p.test));
  const next = doc.toString({ lineWidth: 0 });
  resolveReferences(parseExpectations(next, path));
  return next;
}

/** Keeps only proposals that would be valid in this file and that it does not have yet. */
export function usable(
  proposals: Proposal[],
  file: Expectations,
  text: string,
  path: string,
  tables: Map<string, Set<string>>,
): Proposal[] {
  return proposals.filter((p) => {
    const values = p.kind === "updates" ? p.test.set : p.test.values;
    const columns = tables.get(p.table);
    if (!columns || !Object.keys(values).every((c) => columns.has(c))) return false;
    const same = (existing: Record<string, object>) => Object.values(existing).some((e) => JSON.stringify(e) === JSON.stringify(p.test));
    const t = file.tables[p.table];
    if (t && same(t[p.kind])) return false;
    try {
      addToFile(text, path, p);
      return true;
    } catch {
      return false;
    }
  });
}
