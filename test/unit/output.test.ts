import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { assertTestTarget, targetHost } from "../../src/lib/db.js";
import { errorMessage } from "../../src/lib/errors.js";
import { plain } from "../../src/lib/text.js";
import { junit } from "../../src/modules/report/junit.js";
import { type Report } from "../../src/modules/report/report.js";
import { summary } from "../../src/modules/report/summary.js";

const nasty = '</failure><script>alert(1)</script> | [x](http://evil) \u001b[31m\n::error::"&';
const report: Report = {
  ok: false,
  server: "17",
  matrix: [],
  findings: [{ rule: "rls-off", severity: "error", object: `public.${nasty}`, message: nasty, fix: "x" }],
  ignored: [],
  staleIgnores: [],
  untested: [nasty],
  tests: [
    { table: "public.t", target: nasty, persona: "a", command: "select", allow: false, outcome: "allowed", detail: nasty, passed: false },
  ],
};

describe("output", () => {
  it("removes control characters and line breaks", () => expect(plain("a\u001b[31m\r\n::set-output\u2028b")).toBe("a [31m ::set-output b"));
  it("escapes names in JUnit", () => {
    const out = junit(report);
    expect(out).not.toContain("<script>");
    expect(out).toContain('<testsuites name="rls-prover" tests="2" failures="2">');
  });
  it("escapes names in the job summary", () => {
    const out = summary(report);
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("](http");
    expect(out.split("\n").filter((l) => l.startsWith("::"))).toEqual([]);
  });
});

describe("the test target", () => {
  const check = (url: string, allow?: string) => () => assertTestTarget(url, allow);
  it.each(["postgres://u:p@localhost/db", "postgres://u@127.0.0.1:5/db", "postgresql://u@[::1]/db", "postgres:///db?host=/tmp"])(
    "%s is local",
    (url) => expect(check(url)).not.toThrow(),
  );
  it("refuses another machine, without showing the password", () => {
    expect(check("postgres://u:secret@db.example.com/x")).toThrow("Refused to run tests on db.example.com");
    expect(check("postgres://u:secret@db.example.com/x")).not.toThrow("secret");
  });
  it("sees through a host parameter", () => expect(check("postgres://u@localhost/db?host=db.example.com")).toThrow("Refused"));
  it("accepts exactly the host that was named", () => {
    expect(check("postgres://u@ci-db/x", "ci-db")).not.toThrow();
    expect(check("postgres://u@ci-db.example.com/x", "ci-db")).toThrow("Refused");
  });
  it("reads the host", () => expect(targetHost("postgres://u@DB.Example.com/x")).toBe("db.example.com"));
});

describe("configuration", () => {
  it("treats empty variables as unset", () =>
    expect(loadConfig({ DATABASE_URL: "postgres://x/y", ANTHROPIC_API_KEY: "" }).ANTHROPIC_API_KEY).toBeUndefined());
  it("fails fast, without echoing the value", () => {
    expect(() => loadConfig({ DATABASE_URL: "mysql://u:secret@x" })).toThrow("must start with postgres://");
    expect(() => loadConfig({ DATABASE_URL: "mysql://u:secret@x" })).not.toThrow("secret");
    expect(() => loadConfig({})).toThrow("DATABASE_URL");
  });
  it("spells out connection errors that have no message of their own", () =>
    expect(errorMessage(new AggregateError([new Error("refused a"), new Error("refused b")]))).toBe("refused a; refused b"));
});
