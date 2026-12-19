import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { loadConfig } from "../../src/config.js";
import { withRollback } from "../../src/lib/db.js";
import { parseExpectations, resolveReferences } from "../../src/modules/expectations/file.js";
import { introspect } from "../../src/modules/introspect/repository.js";
import { buildReport, testName } from "../../src/modules/report/report.js";
import { Runner } from "../../src/modules/runner/runner.js";

export const adminUrl = process.env.DATABASE_URL;
export const example = (name: string) => readFileSync(new URL(`../../examples/teams/${name}`, import.meta.url), "utf8");

export interface TestDb {
  url: string;
  sql: (text: string) => Promise<pg.QueryResult>;
  remove: () => Promise<void>;
}

async function asAdmin(text: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  await client.query(text).finally(() => client.end());
}

/** A database of its own. Roles belong to the whole server, so the scripts create them only if they are missing. */
export async function createDb(...scripts: string[]): Promise<TestDb> {
  const name = `rls_test_${randomBytes(6).toString("hex")}`;
  await asAdmin(`create database ${name}`);
  const url = new URL(adminUrl ?? "");
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  for (const s of scripts) await client.query(s);
  return {
    url: url.href,
    sql: (text) => client.query(text),
    remove: async () => {
      await client.end();
      await asAdmin(`drop database ${name} with (force)`);
    },
  };
}

/** Runs the rules against the database and lists the tests that failed, as "name: outcome". */
export async function prove(url: string, yaml: string, env: Record<string, string> = {}) {
  const file = resolveReferences(parseExpectations(yaml, "rls.yml"));
  const config = loadConfig({ DATABASE_URL: url, ...env });
  const roles = [...new Set(Object.values(file.personas).map((p) => p.role))];
  const report = await withRollback(config, "read write", async (db) => {
    const schema = await introspect(db, file.schemas, roles);
    return buildReport(schema, file, await new Runner(db, schema, file).run({ allowData: false }), "error");
  });
  const tests = report.tests ?? [];
  return {
    report,
    tests,
    failed: tests.filter((t) => !t.passed).map((t) => `${testName(t)}: ${t.outcome}`),
    rules: report.findings.map((f) => `${f.rule} ${f.object}`),
    detail: (name: string) => tests.find((t) => testName(t) === name)?.detail,
  };
}
