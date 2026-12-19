#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "./config.js";
import { assertTestTarget, withRollback } from "./lib/db.js";
import { UsageError, errorMessage } from "./lib/errors.js";
import { count, plain } from "./lib/text.js";
import { parseExpectations, readText, resolveReferences } from "./modules/expectations/file.js";
import { type Expectations } from "./modules/expectations/schemas.js";
import { starterFile } from "./modules/expectations/starter.js";
import { matrix } from "./modules/introspect/access.js";
import { type Schema, tableId } from "./modules/introspect/model.js";
import { introspect } from "./modules/introspect/repository.js";
import { junit } from "./modules/report/junit.js";
import { type FailOn, type Report, buildReport } from "./modules/report/report.js";
import { summary } from "./modules/report/summary.js";
import { matrixText, reportText } from "./modules/report/terminal.js";
import { Runner } from "./modules/runner/runner.js";
import { proposeWithClaude } from "./modules/suggest/claude.js";
import { type Proposal, addToFile, proposalPath, readProposals, usable, writeProposals } from "./modules/suggest/proposals.js";
import { proposeByRule } from "./modules/suggest/rules.js";

const HELP = `rls-prover: tests Postgres row level security against the access rules you wrote down

Usage: rls-prover <command> [options]      (reads DATABASE_URL)

  init             write a starter rls.yml from the schema
  matrix           show what each role can do with each table (read only)
  check            report policy mistakes that the catalog alone shows (read only)
  test             check, then run every rule in rls.yml as every persona, and roll it all back
  suggest          propose edge cases into rls.proposals.yml (read only; uses Claude if ANTHROPIC_API_KEY is set)
  accept <id>...   move proposals into rls.yml

  -f, --file <path>       the rules (default rls.yml)
      --schemas <a,b>     schemas to look at (default: the file's, or public)
      --roles <a,b>       roles to look at (default: the personas', or anon, authenticated and service_role)
      --fail-on <level>   findings that fail the run: error (default), warning or never
      --json <path>       also write the report as JSON
      --junit <path>      also write it as JUnit XML
      --allow-host <host> run tests on a database that is not on this machine. Never a live one
      --allow-data        run tests although the tables look like they hold real data
  -v, --verbose           list the tests that passed too

Exit codes: 0 passed, 1 a test or finding failed, 2 could not run, 130 interrupted.`;

const list = (s: string | undefined) =>
  s
    ?.split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const say = (s: string) => process.stdout.write(`${s}\n`);

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        file: { type: "string", short: "f", default: "rls.yml" },
        schemas: { type: "string" },
        roles: { type: "string" },
        "fail-on": { type: "string", default: "error" },
        json: { type: "string" },
        junit: { type: "string" },
        "allow-host": { type: "string" },
        "allow-data": { type: "boolean", default: false },
        verbose: { type: "boolean", short: "v", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    throw new UsageError(`${errorMessage(err)}\nSee rls-prover --help`);
  }
}
type Options = ReturnType<typeof parse>["values"];

function scope(options: Options, file: Expectations | undefined): { schemas: string[]; roles: string[] | undefined } {
  const personas = file ? [...new Set(Object.values(file.personas).map((p) => p.role))] : undefined;
  const asked = list(options.roles);
  return {
    schemas: list(options.schemas) ?? file?.schemas ?? ["public"],
    roles: asked ? [...new Set([...asked, ...(personas ?? [])])] : personas,
  };
}

function finish(report: Report, options: Options, config: Config): number {
  say(reportText(report, options.verbose));
  if (options.json !== undefined) writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`);
  if (options.junit !== undefined) writeFileSync(options.junit, junit(report));
  if (config.GITHUB_STEP_SUMMARY !== undefined) appendFileSync(config.GITHUB_STEP_SUMMARY, summary(report));
  return report.ok ? 0 : 1;
}

async function propose(config: Config, schema: Schema, file: Expectations): Promise<Proposal[]> {
  if (config.ANTHROPIC_API_KEY !== undefined) {
    try {
      return await proposeWithClaude(
        { apiKey: config.ANTHROPIC_API_KEY, model: config.LLM_MODEL, timeoutMs: config.LLM_TIMEOUT_MS },
        schema,
        file,
      );
    } catch (err) {
      process.stderr.write(`Claude did not answer (${plain(errorMessage(err))}). Falling back to the fixed rules.\n`);
    }
  }
  return proposeByRule(file, schema);
}

async function suggest(config: Config, schema: Schema, file: Expectations, text: string, path: string): Promise<void> {
  const target = proposalPath(path);
  const waiting = readProposals(target);
  const tables = new Map(schema.tables.map((t) => [tableId(t), new Set(t.columns.map((c) => c.name))]));
  const known = new Set(Object.values(waiting).map((p) => JSON.stringify(p.test)));
  const fresh = usable(await propose(config, schema, file), file, text, path, tables).filter((p) => !known.has(JSON.stringify(p.test)));
  if (fresh.length === 0) {
    say("Nothing new to propose.");
    return;
  }
  let next = Math.max(0, ...Object.keys(waiting).map((id) => Number(id.replace(/^p/, "")) || 0));
  for (const p of fresh) {
    const id = `p${++next}`;
    waiting[id] = p;
    say(`${id}  ${plain(p.table)}  ${plain(p.name)}  (${p.by})\n    ${plain(p.why)}`);
  }
  writeProposals(target, waiting);
  say(`\n${count(fresh.length, "proposal")} written to ${target}. None counts until you accept it: rls-prover accept p${next}`);
}

function accept(ids: string[], path: string): void {
  if (ids.length === 0) throw new UsageError("Name the proposals to accept, for example: rls-prover accept p1");
  const target = proposalPath(path);
  const waiting = readProposals(target);
  let text = readText(path);
  for (const id of ids) {
    const proposal = waiting[id];
    if (!proposal) throw new UsageError(`There is no proposal ${id} in ${target}`);
    text = addToFile(text, path, proposal);
    delete waiting[id];
  }
  writeFileSync(path, text);
  writeProposals(target, waiting);
  say(`${count(ids.length, "test")} added to ${path}.`);
}

async function main(argv: string[]): Promise<number> {
  const { values: options, positionals } = parse(argv);
  const [command, ...rest] = positionals;
  if (options.help || command === undefined) {
    say(HELP);
    return options.help ? 0 : 2;
  }
  if (!["init", "matrix", "check", "test", "suggest", "accept"].includes(command))
    throw new UsageError(`Unknown command ${command}. See rls-prover --help`);
  if (command !== "accept" && rest.length > 0) throw new UsageError(`Unexpected argument ${rest[0]}`);
  const failOn = options["fail-on"];
  if (failOn !== "error" && failOn !== "warning" && failOn !== "never") throw new UsageError("--fail-on must be error, warning or never");
  const path = options.file;
  if (command === "accept") {
    accept(rest, path);
    return 0;
  }

  const config = loadConfig(process.env);
  const deadline = setTimeout(() => stop(2, `Gave up after RUN_TIMEOUT_MS (${config.RUN_TIMEOUT_MS} ms)`), config.RUN_TIMEOUT_MS);
  deadline.unref();
  if (command === "init") {
    if (existsSync(path)) throw new UsageError(`${path} exists already`);
    const { schemas, roles } = scope(options, undefined);
    const schema = await withRollback(config, "read only", (db) => introspect(db, schemas, roles));
    writeFileSync(path, starterFile(schema, schemas));
    say(`Wrote ${path} with ${count(schema.tables.length, "table")}. Add a row or two to each, and say who may do what.`);
    return 0;
  }

  const needsFile = command === "test" || command === "suggest";
  const text = needsFile || existsSync(path) ? readText(path) : undefined;
  const written = text === undefined ? undefined : parseExpectations(text, path);
  const file = written && resolveReferences(written);
  const { schemas, roles } = scope(options, file);

  if (command === "test" && file) {
    assertTestTarget(config.DATABASE_URL, options["allow-host"]);
    const report = await withRollback(config, "read write", async (db) => {
      const schema = await introspect(db, schemas, roles);
      const results = await new Runner(db, schema, file).run({ allowData: options["allow-data"] });
      return buildReport(schema, file, results, failOn);
    });
    return finish(report, options, config);
  }
  const schema = await withRollback(config, "read only", (db) => introspect(db, schemas, roles));
  if (command === "suggest" && written && text !== undefined) {
    await suggest(config, schema, written, text, path);
    return 0;
  }
  if (command === "matrix") {
    say(matrixText(matrix(schema)));
    if (options.json !== undefined) writeFileSync(options.json, `${JSON.stringify(schema, null, 2)}\n`);
    return 0;
  }
  return finish(buildReport(schema, file, null, failOn satisfies FailOn), options, config);
}

/** The server rolls back once it sees that the connection is gone, so leaving at any moment is safe. */
function stop(code: number, message: string): never {
  process.stderr.write(`${message}. Nothing was committed.\n`);
  process.exit(code);
}
process.on("SIGINT", () => stop(130, "Interrupted"));
process.on("SIGTERM", () => stop(130, "Interrupted"));

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  // The connection string never appears in these messages; Postgres errors name the user and the database at most.
  process.stderr.write(err instanceof UsageError ? `${err.message}\n` : `Could not run: ${plain(errorMessage(err))}\n`);
  process.exitCode = 2;
}
