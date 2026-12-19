import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TestDb, adminUrl, createDb, example, prove } from "./db.js";

const ROLES = `do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
end $$;
grant usage on schema public to public;`;
const TABLE = "create table t (id int primary key, a text); alter table t enable row level security; grant all on t to authenticated;";
const unique = (name: string) => `${name}_${randomBytes(4).toString("hex")}`;

/** One user, one table, one row and the given rules for it. */
const rules = (entry: string, table = "public.t") => `version: 1
personas: { u: { role: authenticated, claims: { sub: u-1 } } }
tables:
  ${table}:
    rows: { one: { ${entry} } }
`;

describe.skipIf(!adminUrl)("edge cases", () => {
  let db: TestDb;
  beforeEach(async () => {
    db = await createDb(ROLES);
  });
  afterEach(() => db.remove());

  it("never takes an error inside a policy for a denial", async () => {
    await db.sql(`${TABLE} create policy p on t to authenticated using (id in (select id from t))`);
    const { tests, failed } = await prove(db.url, rules("values: { id: 1 }"));
    expect(failed).toHaveLength(3);
    expect(tests[0]).toMatchObject({ outcome: "unclear", detail: 'infinite recursion detected in policy for relation "t"' });
  });

  it("gives up on a policy that takes too long, and goes on", async () => {
    await db.sql(`${TABLE} create policy p on t to authenticated using (pg_sleep(5) is null)`);
    const { tests } = await prove(db.url, rules("values: { id: 1 }"), { DB_STATEMENT_TIMEOUT_MS: "200" });
    expect(tests.map((t) => t.outcome)).toEqual(["unclear", "unclear", "unclear"]);
    expect(tests[0]?.detail).toContain("statement timeout");
  });

  it("shows when a missing grant is what denies", async () => {
    await db.sql(`${TABLE} revoke all on t from authenticated; create policy p on t to authenticated using (true)`);
    const { failed, detail } = await prove(db.url, rules("values: { id: 1 }"));
    expect(failed).toEqual([]);
    expect(detail('u cannot update "one"')).toBe("permission denied for table t");
  });

  it("does not guess when the key cannot be read", async () => {
    await db.sql(`${TABLE} revoke select on t from authenticated; grant select (a) on t to authenticated;
      create policy p on t to authenticated using (true)`);
    const { failed, detail } = await prove(db.url, rules("values: { id: 1 }"));
    expect(failed).toEqual(['u cannot select "one": unclear', 'u cannot update "one": allowed', 'u cannot delete "one": allowed']);
    expect(detail('u cannot select "one"')).toContain("not the primary key");
  });

  it("counts restrictive policies when it looks for writes without a filter", async () => {
    await db.sql(`${TABLE} create policy w on t for update to authenticated using (true);
      create policy r on t as restrictive for update to authenticated using (a = 'mine')`);
    expect((await prove(db.url, rules("values: { id: 1, a: theirs }"))).failed).toEqual([]);
    expect((await prove(db.url, rules("values: { id: 1, a: mine }"))).failed).toEqual(['u cannot update "one": allowed']);
  });

  it("does not call a write without a filter allowed when the file allows the write", async () => {
    await db.sql(`${TABLE} create policy w on t for update to authenticated using (true)`);
    expect((await prove(db.url, rules("values: { id: 1 }, update: [u]"))).failed).toEqual(['u can update "one": denied']);
  });

  it("says when a trigger or a constraint decided instead of a policy", async () => {
    await db.sql(`${TABLE} create policy p on t to authenticated using (true);
      create table child (id int primary key, t int references t); grant all on child to authenticated;
      create function skip() returns trigger language plpgsql as 'begin return null; end';
      create trigger s before insert on child for each row when (new.id = 9) execute function skip()`);
    const { tests } = await prove(
      db.url,
      `${rules("values: { id: 1 }, select: [u], update: [u], delete: [u]")}  public.child:
    rows: { kid: { values: { id: 1, t: 1 }, select: [u], update: [u], delete: [u] } }
    inserts: { swallowed: { values: { id: 9 }, allow: [] }, taken: { values: { id: 1 }, allow: [u] } }
`,
    );
    const unclear = tests.filter((t) => t.outcome === "unclear").map((t) => `${t.target} ${t.command}: ${t.detail}`);
    expect(unclear).toEqual([
      'one delete: the policies let it through, then a constraint stopped it: update or delete on table "t" violates foreign key constraint "child_t_fkey" on table "child"',
      "swallowed insert: no row was added and no error raised: a trigger or rule skipped it",
      'taken insert: the policies let it through, then a constraint stopped it: duplicate key value violates unique constraint "child_pkey"',
    ]);
  });

  it("handles names that need quoting, big numbers, arrays, JSON and identity columns", async () => {
    await db.sql(`create table "Odd. ""Name""" ("order" bigint generated always as identity primary key, "select" text[], "Data" jsonb, own text);
      alter table "Odd. ""Name""" enable row level security; grant all on "Odd. ""Name""" to authenticated;
      create policy "it's ""odd""" on "Odd. ""Name""" to authenticated
        using (own = current_setting('request.jwt.claims')::jsonb ->> 'sub' and "select"[1] = 'x' and "Data" @> '{"k": [1]}')`);
    const values = `values: { order: "9223372036854775806", select: [x, y], Data: { k: [1, 2] }, own: "\${u.sub}" }`;
    const { failed } = await prove(db.url, rules(`${values}, select: [u], update: [u], delete: [u]`, `'public.Odd. "Name"'`));
    expect(failed).toEqual([]);
  });

  it("works with plain roles and settings, and reports an app that connects as the owner", async () => {
    const [app, owner] = [unique("app"), unique("owner")];
    const yaml = (role: string) => `version: 1
personas: { one: { role: ${role}, settings: { app.tenant_id: "1" } }, two: { role: ${role}, settings: { app.tenant_id: "2" } } }
tables: { public.t: { rows: { row: { values: { id: 1, tenant: 1 }, select: [one] } } } }
`;
    await db.sql(`create role ${app}; create role ${owner}`);
    try {
      await db.sql(`create table t (id int primary key, tenant int); alter table t owner to ${owner};
        alter table t enable row level security; grant select on t to ${app};
        create policy p on t using (tenant = current_setting('app.tenant_id')::int)`);
      expect(await prove(db.url, yaml(app))).toMatchObject({ failed: [], rules: [] });
      const asOwner = await prove(db.url, yaml(owner));
      expect(asOwner.rules).toContain("owner-bypass public.t");
      expect(asOwner.failed).toContain('two cannot select "row": allowed');
      await db.sql("alter table t force row level security");
      expect((await prove(db.url, yaml(owner))).rules).not.toContain("owner-bypass public.t");
    } finally {
      await db.sql(`drop table if exists t; drop role ${app}; drop role ${owner}`);
    }
  });

  it("follows views down to the tables, with the right owner's rights", async () => {
    await db.sql(`${TABLE} create policy p on t to authenticated using (false);
      create view plain as select * from t; create view safe with (security_invoker = on) as select * from t;
      create view safe_over_plain with (security_invoker) as select * from plain;
      create view plain_over_safe as select * from safe; create materialized view copy as select * from t;
      create materialized view copy_of_safe as select * from safe; create view hidden as select * from t; create view harmless as select 1 as x;
      grant select on plain, safe, safe_over_plain, plain_over_safe, copy, copy_of_safe, harmless to authenticated`);
    const { rules: found } = await prove(db.url, rules("values: { id: 1 }"));
    expect(found.filter((r) => r.startsWith("view"))).toEqual([
      "view-bypass public.copy",
      "view-bypass public.copy_of_safe",
      "view-bypass public.plain",
      "view-bypass public.safe_over_plain",
    ]);
    // The findings match what Postgres does: the policy hides the row, and only the views reported show it.
    await db.sql("insert into t values (1); refresh materialized view copy_of_safe; set role authenticated");
    const seen = await db.sql(`select (select count(*) from safe) as safe, (select count(*) from plain) as plain,
      (select count(*) from safe_over_plain) as safe_over_plain, (select count(*) from plain_over_safe) as plain_over_safe,
      (select count(*) from copy_of_safe) as copy_of_safe`);
    expect(seen.rows).toEqual([{ safe: "0", plain: "1", safe_over_plain: "1", plain_over_safe: "0", copy_of_safe: "1" }]);
  });

  it("refuses a file that does not fit the database", async () => {
    await db.sql(`${TABLE} create table keyless (id int); create table parent (id int primary key);
      create table kid (id int primary key, p int references parent)`);
    const fails = (yaml: string) => expect(prove(db.url, yaml)).rejects;
    await fails(rules("values: { id: 1 }", "public.nope")).toThrow("public.nope is not a table");
    await fails(rules("values: { id: 1, b: 2 }")).toThrow('there is no column "b"');
    await fails(rules("values: { id: 1 }", "public.keyless")).toThrow("no primary key");
    await fails(rules("values: { a: x }")).toThrow('give a value for the primary key "id"');
    await fails(rules("values: { id: x }")).toThrow("Could not add public.t one: invalid input syntax for type integer");
    await fails(rules("values: { id: 1, p: 7 }", "public.kid")).toThrow("violates foreign key constraint");
    await fails(rules("values: { id: 1 }").replace("role: authenticated", "role: nobody_here")).toThrow("No such role in this database");
  });

  it("refuses tables that look like they hold real data", async () => {
    await db.sql(`${TABLE} insert into t select g from generate_series(1, 10001) g`);
    await db.sql("analyze t");
    await expect(prove(db.url, rules("values: { id: 0 }"))).rejects.toThrow("holds about 10,001 rows, which looks like real data");
  });

  it("says so when the connecting user cannot add rows", async () => {
    const login = unique("weak");
    await db.sql(`${TABLE} create role ${login} login password 'x' in role authenticated`);
    const url = new URL(db.url);
    url.username = login;
    url.password = "x";
    try {
      await expect(prove(url.href, rules("values: { id: 1 }"))).rejects.toThrow("must own the tables or bypass row level security");
    } finally {
      await db.sql(`drop role ${login}`);
    }
  });

  it("stops when the connection is lost, instead of reporting denials", async () => {
    await db.sql(`${TABLE} create function cut() returns boolean language sql volatile security definer
        as 'select pg_terminate_backend(pg_backend_pid())';
      create policy p on t to authenticated using (cut())`);
    await expect(prove(db.url, rules("values: { id: 1 }"))).rejects.toThrow(/terminating connection|Connection terminated/);
  });

  it("works with a file that only names roles", async () => {
    await db.sql(example("schema.sql"));
    const { rules: found } = await prove(db.url, "version: 1\npersonas: { a: { role: anon }, s: { role: service_role } }\n");
    expect(found).toEqual(["open-read public.plans"]);
  });
});
