import { describe, expect, it } from "vitest";
import { alwaysTrue, cell } from "../../src/modules/introspect/access.js";
import { findings } from "../../src/modules/introspect/findings.js";
import { type Policy, type Table } from "../../src/modules/introspect/model.js";

const user = { name: "app", bypass: false };
const policy = (over: Partial<Policy>): Policy => ({
  name: "p",
  command: null,
  permissive: true,
  roles: ["app"],
  to: ["app"],
  using: "(owner = 1)",
  check: null,
  ...over,
});
const table = (over: Partial<Table>): Table => ({
  oid: 1,
  schema: "public",
  name: "t",
  rls: true,
  forced: false,
  rowEstimate: 0,
  columns: [],
  primaryKey: ["id"],
  policies: [],
  access: [
    {
      role: "app",
      owns: false,
      granted: { select: true, insert: true, update: true, delete: false },
      truncate: false,
      selectable: ["id"],
      updatable: ["id"],
    },
  ],
  ...over,
});

describe("alwaysTrue", () => {
  it.each(["true", "(true)", "(1 = 1)", "('a'::text = 'a'::text)", "('it''s'::text = 'it''s'::text)"])("%s", (e) =>
    expect(alwaysTrue(e)).toBe(true),
  );
  it.each([null, "false", "(a = a)", "(1 = 2)", "(true OR x)", "(auth.uid() = id)", "('a'::text = 'b'::text)", "((1 = 1) AND (x = 2))"])(
    "not %s",
    (e) => expect(alwaysTrue(e)).toBe(false),
  );
});

describe("cell", () => {
  const at = (over: Partial<Table>, command: "select" | "delete" = "select") => cell(table(over), user, command);
  it("needs a grant first", () => expect(at({ policies: [policy({})] }, "delete")).toBe("none"));
  it("is open without row level security", () => expect(at({ rls: false })).toBe("open"));
  it("is blocked without a policy for the command", () => expect(at({ policies: [policy({ command: "insert" })] })).toBe("blocked"));
  it("is blocked when only restrictive policies apply", () => expect(at({ policies: [policy({ permissive: false })] })).toBe("blocked"));
  it("follows the policies", () => expect(at({ policies: [policy({})] })).toBe("policy"));
  it("is open when one of several permissive policies is always true", () =>
    expect(at({ policies: [policy({}), policy({ using: "true" })] })).toBe("open"));
  it("is not open when a restrictive policy narrows the always-true one", () =>
    expect(at({ policies: [policy({ using: "true" }), policy({ permissive: false })] })).toBe("policy"));
  it("ignores policies for other roles", () => expect(at({ policies: [policy({ roles: [] })] })).toBe("blocked"));
  it("is bypassed by BYPASSRLS", () => expect(cell(table({}), { name: "app", bypass: true }, "select")).toBe("bypass"));
});

describe("findings", () => {
  const rules = (over: Partial<Table>) => findings({ server: "17", roles: [user], tables: [table(over)], views: [] }).map((f) => f.rule);
  it("reports an update policy whose check accepts anything", () =>
    expect(rules({ policies: [policy({ command: "update", check: "true" })] })).toEqual(["unchecked-update"]));
  it("accepts an update policy without a check, because USING stands in", () =>
    expect(rules({ policies: [policy({ command: "update" })] })).toEqual([]));
  it("does not report an open check that a restrictive policy narrows", () =>
    expect(rules({ policies: [policy({ command: "update", check: "true" }), policy({ permissive: false })] })).toEqual([]));
  it("says nothing about a table nobody can reach", () => expect(rules({ rls: false, access: [] })).toEqual([]));
  it("reports policies that nothing applies", () =>
    expect(rules({ rls: false, policies: [policy({})] })).toEqual(["policies-without-rls"]));
  it("reports user_metadata", () =>
    expect(rules({ policies: [policy({ command: "select", using: "((auth.jwt() -> 'user_metadata'::text) = x)" })] })).toEqual([
      "user-metadata",
    ]));
});
