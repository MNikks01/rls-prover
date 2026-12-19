import { count, md } from "../../lib/text.js";
import { COMMANDS } from "../introspect/model.js";
import { type Report, WHAT_A_PASS_SHOWS, testName } from "./report.js";

const CELLS = { none: "no grant", blocked: "blocked", policy: "by policy", open: "**every row**", bypass: "bypasses" };
/** GitHub cuts a summary off at 1 MB. */
const MAX_LINES = 200;

const table = (head: string[], rows: string[][]): string[] => [
  `| ${head.join(" | ")} |`,
  `|${head.map(() => " --- |").join("")}`,
  ...rows.slice(0, MAX_LINES).map((r) => `| ${r.join(" | ")} |`),
  ...(rows.length > MAX_LINES ? ["", `${rows.length - MAX_LINES} more are in the log.`] : []),
  "",
];

/** Markdown for the GitHub job summary. */
export function summary(report: Report): string {
  const tests = report.tests ?? [];
  const failed = tests.filter((t) => !t.passed);
  const lines = [`## Row level security: ${report.ok ? "passed" : "failed"}`, ""];
  if (report.tests)
    lines.push(
      `${(tests.length - failed.length).toLocaleString("en-US")} of ${count(tests.length, "test")} passed. ${WHAT_A_PASS_SHOWS}`,
      "",
    );
  if (failed.length > 0)
    lines.push(
      "### Failed tests",
      "",
      ...table(
        ["Table", "The file says", "Postgres says"],
        failed.map((t) => [md(t.table), md(testName(t)), `${t.outcome}: ${md(t.detail)}`]),
      ),
    );
  if (report.findings.length > 0)
    lines.push(
      "### Findings",
      "",
      ...table(
        ["", "Rule", "Object", "What", "Fix"],
        report.findings.map((f) => [f.severity, f.rule, md(f.object), md(f.message), md(f.fix)]),
      ),
    );
  if (report.untested.length > 0)
    lines.push(`Nothing tests ${count(report.untested.length, "table")}: ${report.untested.slice(0, 50).map(md).join(", ")}`, "");
  lines.push(
    "<details><summary>Policy matrix</summary>",
    "",
    ...table(
      ["Table", "Role", ...COMMANDS],
      report.matrix.map((r) => [md(r.table), md(r.role), ...COMMANDS.map((c) => CELLS[r.cells[c]])]),
    ),
    "</details>",
    "",
  );
  return lines.join("\n");
}
