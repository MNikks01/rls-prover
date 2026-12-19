import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDb, adminUrl, createDb, example, prove } from "./db.js";

const rules = example("rls.yml");

describe.skipIf(!adminUrl)("the teams app", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createDb(example("schema.sql"));
  });
  afterAll(() => db.remove());

  it("passes as written, and leaves nothing behind", async () => {
    const { report, tests, failed } = await prove(db.url, rules);
    expect(failed).toEqual([]);
    expect(tests).toHaveLength(175);
    expect(report).toMatchObject({ ok: true, findings: [], untested: [], staleIgnores: [] });
    const left = await db.sql(
      "select (select count(*) from auth.users) + (select count(*) from teams) + (select count(*) from notes) as n",
    );
    expect(left.rows).toEqual([{ n: "0" }]);
  });

  /** Each mistake on its own must be caught, or a pass would mean little. */
  const broken = async (sql: string) => {
    const own = await createDb(example("schema.sql"), sql);
    try {
      return await prove(own.url, rules);
    } finally {
      await own.remove();
    }
  };

  it("catches a role check that was forgotten", async () => {
    const { failed } = await broken(`alter policy "admins manage members" on members using (team_id in (select my_teams()))`);
    expect(failed).toContain('max cannot update "max becomes admin": allowed');
    expect(failed).toContain('max cannot insert "new into Red": allowed');
  });

  it("catches a row that can be given to another team", async () => {
    const { failed, rules: found } = await broken(`alter policy "members edit live projects" on projects with check (true)`);
    expect(failed).toEqual(['ada cannot update "move it to Blue": allowed', 'max cannot update "move it to Blue": allowed']);
    expect(found).toEqual(["unchecked-update public.projects"]);
  });

  it("catches a table that people can no longer read", async () => {
    const { failed } = await broken(`alter policy "members see projects" on projects using (false)`);
    expect(failed).toContain('max can select "Red project": denied');
  });

  it("catches an update policy that only the select policy was hiding", async () => {
    const hole = `alter policy "members edit live projects" on projects using (not archived) with check (true)`;
    const { failed, detail } = await broken(hole);
    expect(failed).toContain('bea cannot update "Red project": allowed');
    expect(detail('bea cannot update "Red project"')).toContain("only a statement that reads a column");
    // An archived project does not meet the policy's condition, so it is rightly reported as safe.
    expect(failed).not.toContain('bea cannot update "archived project": allowed');

    // The report's claim, acted out: with a WHERE nothing happens, without one the other team's project is changed.
    const own = await createDb(example("schema.sql"), hole);
    try {
      await own.sql("insert into teams values (1, 'Red'); insert into projects values (1, 1, 'Site')");
      await own.sql(`set role authenticated; set request.jwt.claims = '{"sub":"bea00000-0000-4000-8000-000000000003"}'`);
      expect((await own.sql("update projects set name = 'hacked' where id = 1")).rowCount).toBe(0);
      expect((await own.sql("update projects set name = 'hacked'")).rowCount).toBe(1);
    } finally {
      await own.remove();
    }
  });

  it("finds all five mistakes of the broken example", async () => {
    const { rules: found, report } = await broken(example("mistakes.sql"));
    expect(found).toEqual([
      "rls-off public.audit_log",
      "open-write public.notes",
      "unchecked-update public.notes",
      "unchecked-update public.projects",
      "view-bypass public.invoice_totals",
    ]);
    expect(report).toMatchObject({ ok: false, untested: ["public.audit_log"] });
  });
});
