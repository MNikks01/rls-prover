import { describe, expect, it } from "vitest";
import { parseExpectations, resolveReferences } from "../../src/modules/expectations/file.js";
import { generateTests } from "../../src/modules/expectations/generate.js";
import { addToFile, proposalPath, usable, type Proposal } from "../../src/modules/suggest/proposals.js";

const FILE = `version: 1
personas:
  alice: { role: authenticated, claims: { sub: a-1, app_metadata: { team: 7 } } }
  alice.b: { role: authenticated, claims: { sub: ab-1 } }
  bob: { role: authenticated, claims: { sub: b-1 } }
tables:
  public.notes:
    rows: # the rows
      hers: { values: { id: 1, owner: "\${alice.sub}", team: "\${alice.app_metadata.team}" }, select: [alice] }
`;
const load = (text: string) => resolveReferences(parseExpectations(text, "rls.yml"));
const hers = (text: string) => load(text).tables["public.notes"]?.rows.hers?.values;

describe("the rules file", () => {
  it("fills in claims, nested ones too, with their type", () => expect(hers(FILE)).toEqual({ id: 1, owner: "a-1", team: 7 }));
  it("takes the longest persona name that fits", () => expect(hers(FILE.replace("${alice.sub}", "${alice.b.sub}"))?.owner).toBe("ab-1"));
  it("rejects a claim nobody has", () =>
    expect(() => load(FILE.replace("${alice.sub}", "${alice.email}"))).toThrow(
      "public.notes hers: no persona has the claim ${alice.email}",
    ));
  it("rejects a persona that is not declared", () =>
    expect(() => load(FILE.replace("select: [alice]", "select: [alcie]"))).toThrow('"alcie" is not one of the personas'));
  it("rejects a misspelled key instead of ignoring it", () => expect(() => load(FILE.replace("select:", "selects:"))).toThrow("selects"));
  it("rejects built-in settings", () =>
    expect(() =>
      load(FILE.replace("{ role: authenticated, claims: { sub: b-1 } }", "{ role: x, settings: { session_replication_role: replica } }")),
    ).toThrow("must look like app.tenant_id"));
  it("rejects broken YAML", () => expect(() => load("a: [")).toThrow("not valid YAML"));
  it("rejects an update of a row that is not there", () =>
    expect(() => load(`${FILE}    updates:\n      x: { row: his, set: { id: 2 }, allow: [] }\n`)).toThrow(
      '"his" is not one of the table\'s rows',
    ));
  it("rejects an alias bomb", () => {
    const keys = [..."abcdefgh"];
    const bomb = keys.map(
      (k, i) =>
        `${k}: &${k} [${Array(10)
          .fill(i === 0 ? "x" : `*${keys[i - 1]}`)
          .join(",")}]`,
    );
    expect(() => load(bomb.join("\n"))).toThrow(/alias/i);
  });
});

describe("generated tests", () => {
  it("cover every persona for every command, and expect denial from whoever is not listed", () => {
    const tests = generateTests(load(FILE));
    expect(tests).toHaveLength(9);
    expect(tests.filter((t) => t.allow).map((t) => `${t.persona} ${t.command}`)).toEqual(["alice select"]);
  });
});

describe("proposals", () => {
  const test = { row: "hers", set: { owner: "${bob.sub}" }, allow: [] as string[] };
  const give: Proposal = { kind: "updates", by: "claude", table: "public.notes", name: "give it away", why: "x", test };
  const tables = new Map([["public.notes", new Set(["id", "owner", "team"])]]);
  const keep = (p: Proposal) => usable([p], parseExpectations(FILE, "f"), FILE, "f", tables).length === 1;

  it("are added without losing comments", () => {
    const next = addToFile(FILE, "rls.yml", give);
    expect(next).toContain("# the rows");
    expect(generateTests(load(next))).toHaveLength(12);
  });
  it("are added where a key was left empty", () =>
    expect(addToFile(`${FILE}    updates: {}\n`, "rls.yml", give)).toContain("give it away"));
  it("cannot replace an entry", () => expect(() => addToFile(addToFile(FILE, "f", give), "f", give)).toThrow("already has"));
  it("are kept when they fit", () => expect(keep(give)).toBe(true));
  it("are left out when they name an unknown persona, row, column, table or claim", () => {
    expect(keep({ ...give, test: { ...test, allow: ["eve"] } })).toBe(false);
    expect(keep({ ...give, test: { ...test, row: "his" } })).toBe(false);
    expect(keep({ ...give, test: { ...test, set: { nope: "1" } } })).toBe(false);
    expect(keep({ ...give, table: "public.other" })).toBe(false);
    expect(keep({ ...give, test: { ...test, set: { owner: "${bob.email}" } } })).toBe(false);
  });
  it("go next to the rules", () => expect(proposalPath("a/rls.yaml")).toBe("a/rls.proposals.yml"));
});
