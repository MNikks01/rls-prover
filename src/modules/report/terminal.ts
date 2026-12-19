import { styleText } from "node:util";
import { count, plain } from "../../lib/text.js";
import { type Cell, type MatrixRow } from "../introspect/access.js";
import { COMMANDS } from "../introspect/model.js";
import { type TestResult } from "../runner/runner.js";
import { type Report, WHAT_A_PASS_SHOWS, testName } from "./report.js";

type Style = "red" | "yellow" | "green" | "dim" | "bold";
/** styleText leaves the colours out when the output is a file or NO_COLOR is set. */
const paint = (style: Style, s: string) => styleText(style, s, { stream: process.stdout });

const CELLS: Record<Cell, [string, Style]> = {
  none: ["no grant", "dim"],
  blocked: ["blocked", "dim"],
  policy: ["by policy", "green"],
  open: ["EVERY ROW", "red"],
  bypass: ["bypasses", "yellow"],
};

export function matrixText(rows: MatrixRow[]): string {
  const wide = (pick: (r: MatrixRow) => string, title: string) => Math.max(title.length, ...rows.map((r) => plain(pick(r)).length)) + 2;
  const [tables, roles] = [wide((r) => r.table, "table"), wide((r) => r.role, "role")];
  const head = "table".padEnd(tables) + "role".padEnd(roles) + COMMANDS.map((c) => c.padEnd(11)).join("");
  const lines = rows.map((r, i) => {
    const first = rows[i - 1]?.table !== r.table;
    const cells = COMMANDS.map((c) => paint(CELLS[r.cells[c]][1], CELLS[r.cells[c]][0].padEnd(11)));
    return (first ? plain(r.table) : "").padEnd(tables) + plain(r.role).padEnd(roles) + cells.join("");
  });
  return [paint("bold", head.trimEnd()), ...lines].join("\n");
}

export function findingsText(report: Report): string {
  const lines = report.findings.map((f) => {
    const mark = f.severity === "error" ? paint("red", "error  ") : paint("yellow", "warning");
    return `  ${mark} ${f.rule}  ${plain(f.object)}\n          ${plain(f.message)}\n          ${paint("dim", `fix: ${plain(f.fix)}`)}`;
  });
  for (const f of report.ignored) lines.push(paint("dim", `  ignored ${f.rule}  ${plain(f.object)}: ${plain(f.reason)}`));
  for (const s of report.staleIgnores)
    lines.push(`  ${paint("yellow", "warning")} nothing matches this entry under ignore any more: ${plain(s)}`);
  return [paint("bold", "Findings"), ...(lines.length > 0 ? lines : ["  none"])].join("\n");
}

function testsText(report: Report, tests: TestResult[], verbose: boolean): string {
  const lines = [paint("bold", "Tests")];
  for (const [table, of] of Map.groupBy(tests, (t) => t.table)) {
    const failed = of.filter((t) => !t.passed);
    const mark = failed.length === 0 ? paint("green", "✓") : paint("red", "✗");
    lines.push(`  ${mark} ${plain(table)}  ${of.length - failed.length} of ${of.length} passed`);
    for (const t of verbose ? of : failed) {
      lines.push(`      ${t.passed ? paint("green", "✓") : paint("red", "✗")} ${plain(testName(t))}`);
      lines.push(paint("dim", `        ${t.outcome}: ${plain(t.detail)}`));
    }
  }
  if (tests.length === 0) lines.push("  the file lists no rows, inserts or updates yet");
  if (report.untested.length > 0)
    lines.push(
      `  ${paint("yellow", "!")} nothing tests ${count(report.untested.length, "table")}: ${report.untested.slice(0, 10).map(plain).join(", ")}${report.untested.length > 10 ? ", ..." : ""}`,
    );
  return lines.join("\n");
}

export function reportText(report: Report, verbose: boolean): string {
  const parts = [findingsText(report)];
  if (report.tests) parts.push(testsText(report, report.tests, verbose));
  const errors = report.findings.filter((f) => f.severity === "error").length;
  const failed = report.tests?.filter((t) => !t.passed).length ?? 0;
  const totals = [
    ...(report.tests ? [`${(report.tests.length - failed).toLocaleString("en-US")} of ${count(report.tests.length, "test")} passed`] : []),
    count(errors, "error"),
    count(report.findings.length - errors, "warning"),
  ].join(", ");
  parts.push(`${report.ok ? paint("green", "PASS") : paint("red", "FAIL")}  ${totals}`);
  if (report.tests && report.ok) parts.push(paint("dim", WHAT_A_PASS_SHOWS));
  return parts.join("\n\n");
}
