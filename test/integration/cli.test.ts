import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDb, adminUrl, createDb, example } from "./db.js";

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

describe.skipIf(!adminUrl)("the command line", () => {
  let good: TestDb;
  let bad: TestDb;
  beforeAll(async () => {
    good = await createDb(example("schema.sql"));
    bad = await createDb(example("schema.sql"), example("mistakes.sql"));
  });
  afterAll(() => Promise.all([good.remove(), bad.remove()]));

  const folder = (rules?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "rls-"));
    if (rules !== undefined) writeFileSync(join(dir, "rls.yml"), rules);
    return dir;
  };
  const start = (dir: string, args: string[], env: Record<string, string>) =>
    spawn(process.execPath, [CLI, ...args], { cwd: dir, env: { PATH: process.env.PATH, ...env } });
  const finish = (child: ChildProcess) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      let out = "";
      child.stdout?.on("data", (c: Buffer) => (out += c.toString()));
      child.stderr?.on("data", (c: Buffer) => (out += c.toString()));
      child.on("close", (code) => done({ code, out }));
    });
  const run = (dir: string, args: string[], env: Record<string, string> = { DATABASE_URL: good.url }) => finish(start(dir, args, env));

  it("passes, and writes JSON, JUnit and the job summary", async () => {
    const dir = folder(example("rls.yml"));
    const args = ["test", "--json", "r.json", "--junit", "r.xml"];
    const { code, out } = await run(dir, args, { DATABASE_URL: good.url, GITHUB_STEP_SUMMARY: join(dir, "s.md") });
    expect(out).toContain("PASS  175 of 175 tests passed");
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "r.json"), "utf8"))).toMatchObject({ ok: true });
    expect(readFileSync(join(dir, "r.xml"), "utf8")).toContain('failures="0"');
    expect(readFileSync(join(dir, "s.md"), "utf8")).toContain("175");
  });

  it("fails on mistakes, and --fail-on changes only what findings do", async () => {
    const dir = folder(example("rls.yml"));
    const env = { DATABASE_URL: bad.url };
    expect((await run(dir, ["test"], env)).code).toBe(1);
    expect((await run(dir, ["check"], env)).code).toBe(1);
    expect((await run(dir, ["check", "--fail-on", "never"], env)).code).toBe(0);
    expect((await run(dir, ["test", "--fail-on", "never"], env)).code).toBe(1);
  });

  it("goes from an empty folder to a first run", async () => {
    const dir = folder();
    expect((await run(dir, ["init"])).out).toContain("Wrote rls.yml with 6 tables");
    expect((await run(dir, ["init"])).out).toContain("exists already");
    // An identity column cannot be set by the app, but a test row must name its key.
    expect(readFileSync(join(dir, "rls.yml"), "utf8")).toMatch(/"public.notes":\n {4}# id: bigint \(needed\)/);
    const first = await run(dir, ["test"]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("nothing tests 6 tables");
    expect((await run(dir, ["matrix"])).out).toMatch(/authenticated\s+by policy/);
  });

  it("proposes without a key, and tests a proposal only once it is accepted", async () => {
    const dir = folder(example("rls.yml"));
    expect((await run(dir, ["suggest"])).out).toMatch(/p1 .*\(rules\)/);
    expect(existsSync(join(dir, "rls.proposals.yml"))).toBe(true);
    expect((await run(dir, ["test"])).out).toContain("175 of 175");
    expect((await run(dir, ["suggest"])).out).toContain("Nothing new to propose");
    expect((await run(dir, ["accept", "p1"], {})).out).toContain("1 test added to rls.yml");
    expect((await run(dir, ["test"])).out).toMatch(/PASS {2}180 of 180/);
    expect(await run(dir, ["accept", "p1"], {})).toMatchObject({ code: 2 });
  });

  it.each([
    ["no DATABASE_URL", ["test"], {}, "DATABASE_URL"],
    ["a database that is down", ["test"], { DATABASE_URL: "postgres://u:hunter2@127.0.0.1:1/x" }, "Could not run"],
    ["a remote database", ["test"], { DATABASE_URL: "postgres://u:hunter2@db.example.com/x" }, "Refused to run tests on db.example.com"],
    ["an unknown command", ["tset"], {}, "Unknown command"],
    ["an unknown option", ["test", "--fial-on", "x"], {}, "--fial-on"],
    ["a bad level", ["test", "--fail-on", "x"], {}, "--fail-on must be"],
    ["a missing file", ["test", "-f", "nope.yml"], { DATABASE_URL: "postgres://u@localhost/x" }, "nope.yml"],
  ])("exits 2 with %s, without showing the password", async (_, args, env, message) => {
    const { code, out } = await run(folder(example("rls.yml")), args, env);
    expect(out).toContain(message);
    expect(out).not.toContain("hunter2");
    expect(code).toBe(2);
  });

  describe("cut short", () => {
    let slow: TestDb;
    beforeAll(async () => {
      slow = await createDb(example("schema.sql"), `alter policy "members see their teams" on public.teams using (pg_sleep(20) is null)`);
    });
    afterAll(() => slow.remove());
    const env = () => ({ DATABASE_URL: slow.url, DB_STATEMENT_TIMEOUT_MS: "60000" });
    const sessions = async (more = "") => {
      const others = "select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()";
      return (await slow.sql(`${others} ${more}`)).rowCount ?? 0;
    };
    /** The policy sleeps for 20 s, so a session that ends sooner shows that the server noticed. */
    const nothingLeft = async () => {
      const since = Date.now();
      while ((await sessions()) > 0) expect(Date.now() - since).toBeLessThan(5_000);
      const { rows } = await slow.sql("select count(*)::int as n from public.teams");
      expect(rows).toEqual([{ n: 0 }]);
    };

    it("stops at the deadline and leaves nothing", async () => {
      const { code, out } = await run(folder(example("rls.yml")), ["test"], { ...env(), RUN_TIMEOUT_MS: "1500" });
      expect(out).toContain("Gave up after RUN_TIMEOUT_MS");
      expect(code).toBe(2);
      await nothingLeft();
    });

    it("stops when interrupted and leaves nothing", async () => {
      const child = start(folder(example("rls.yml")), ["test"], env());
      const done = finish(child);
      // Wait until it is in the middle of a test, with its rows added.
      while ((await sessions("and wait_event = 'PgSleep'")) === 0);
      child.kill("SIGINT");
      expect(await done).toMatchObject({ code: 130 });
      await nothingLeft();
    });
  });
});
