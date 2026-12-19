import { type Expectations } from "../expectations/schemas.js";
import { type MatrixRow, matrix, reachedBy } from "../introspect/access.js";
import { type Finding, findings } from "../introspect/findings.js";
import { type Schema, tableId } from "../introspect/model.js";
import { type TestResult } from "../runner/runner.js";

export type FailOn = "error" | "warning" | "never";

export interface Report {
  ok: boolean;
  server: string;
  matrix: MatrixRow[];
  findings: Finding[];
  ignored: (Finding & { reason: string })[];
  /** Entries under ignore that match nothing any more. */
  staleIgnores: string[];
  /** Null when the command ran no tests. */
  tests: TestResult[] | null;
  /** Tables that a tested role can reach and that the file says nothing about. */
  untested: string[];
}

export const WHAT_A_PASS_SHOWS =
  "A pass shows what this database answered for these people, rows and commands. It says nothing about people, rows, functions or views that the file does not name.";

export const testName = (t: TestResult): string => `${t.persona} ${t.allow ? "can" : "cannot"} ${t.command} "${t.target}"`;

export function buildReport(schema: Schema, file: Expectations | undefined, tests: TestResult[] | null, failOn: FailOn): Report {
  const all = findings(schema);
  const ignore = file?.ignore ?? [];
  const reasonFor = (f: Finding) => ignore.find((i) => i.rule === f.rule && i.object === f.object)?.reason;
  const open = all.filter((f) => reasonFor(f) === undefined);
  const held = schema.roles.filter((r) => !r.bypass);
  const tested = new Set(tests?.map((t) => t.table));
  const failing = open.some((f) => failOn === "warning" || (failOn === "error" && f.severity === "error"));
  return {
    ok: !failing && (tests ?? []).every((t) => t.passed),
    server: schema.server,
    matrix: matrix(schema),
    findings: open,
    ignored: all.flatMap((f) => {
      const reason = reasonFor(f);
      return reason === undefined ? [] : [{ ...f, reason }];
    }),
    staleIgnores: ignore.filter((i) => !all.some((f) => f.rule === i.rule && f.object === i.object)).map((i) => `${i.rule} ${i.object}`),
    tests,
    untested: tests ? schema.tables.filter((t) => reachedBy(t, held).length > 0 && !tested.has(tableId(t))).map(tableId) : [],
  };
}
