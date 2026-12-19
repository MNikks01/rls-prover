import { xml } from "../../lib/text.js";
import { type Report, testName } from "./report.js";

/** One suite per table and one for the findings, in the JUnit form that CI systems read. */
export function junit(report: Report): string {
  const suite = (name: string, cases: { name: string; failure?: string }[]) =>
    [
      `  <testsuite name="${xml(name)}" tests="${cases.length}" failures="${cases.filter((c) => c.failure !== undefined).length}">`,
      ...cases.map((c) =>
        c.failure === undefined
          ? `    <testcase classname="${xml(name)}" name="${xml(c.name)}"/>`
          : `    <testcase classname="${xml(name)}" name="${xml(c.name)}"><failure message="${xml(c.failure)}"/></testcase>`,
      ),
      "  </testsuite>",
    ].join("\n");
  const tests = report.tests ?? [];
  const suites = [...Map.groupBy(tests, (t) => t.table)].map(([table, tests]) =>
    suite(
      table,
      tests.map((t) => ({ name: testName(t), ...(t.passed ? {} : { failure: `${t.outcome}: ${t.detail}` }) })),
    ),
  );
  const errors = report.findings.filter((f) => f.severity === "error");
  suites.push(
    suite(
      "findings",
      errors.map((f) => ({ name: `${f.rule} ${f.object}`, failure: f.message })),
    ),
  );
  const totals = `tests="${tests.length + errors.length}" failures="${tests.filter((t) => !t.passed).length + errors.length}"`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="rls-prover" ${totals}>\n${suites.join("\n")}\n</testsuites>\n`;
}
