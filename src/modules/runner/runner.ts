import pg from "pg";
import { type Db, ident, literal } from "../../lib/db.js";
import { UsageError } from "../../lib/errors.js";
import { type TestCase, generateTests } from "../expectations/generate.js";
import { type Expectations, type Persona, type RowValues } from "../expectations/schemas.js";
import { applies, heldToPolicies } from "../introspect/access.js";
import { type Access, type Policy, type Schema, type Table, tableId } from "../introspect/model.js";

/** unclear: Postgres gave an answer that settles nothing, such as an error inside a policy. It never passes a test. */
export interface Probe {
  outcome: "allowed" | "denied" | "unclear";
  detail: string;
}
export interface TestResult extends TestCase, Probe {
  passed: boolean;
}

const MAX_TESTS = 50_000;
/** Above this, the tables under test look like real data. */
const MAX_ROWS = 10_000;

const nameOf = (table: Table) => `${ident(table.schema)}.${ident(table.name)}`;
/** A JSON record read as a row of the table, which gives every value its column's own type. */
const record = (table: Table, json: string) => `jsonb_populate_record(null::${nameOf(table)}, ${json})`;
const columnsOf = (values: RowValues) => Object.keys(values).map(ident).join(", ");
const isRow = (table: Table) => table.primaryKey.map((c) => `t.${ident(c)} = (${record(table, "$1::jsonb")}).${ident(c)}`).join(" and ");

/** Anything else, such as a lost connection, is not an answer from a policy and must stop the run. */
function fromPostgres(err: unknown): pg.DatabaseError {
  if (err instanceof pg.DatabaseError && err.severity !== "FATAL" && err.severity !== "PANIC") return err;
  throw err;
}

export class Runner {
  /** Each declared row as the database stored it, as JSON text so that big numbers keep every digit. */
  private readonly stored = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly schema: Schema,
    private readonly file: Expectations,
  ) {}

  async run(options: { allowData: boolean }): Promise<TestResult[]> {
    const tests = generateTests(this.file);
    if (tests.length > MAX_TESTS)
      throw new UsageError(`The file makes ${tests.length} tests and the limit is ${MAX_TESTS}. Split it into several files`);
    this.checkFile();
    if (!options.allowData) this.refuseRealData();
    await this.addRows();
    const results: TestResult[] = [];
    for (const test of tests) {
      const probe = await this.probe(test);
      results.push({ ...test, ...probe, passed: probe.outcome === (test.allow ? "allowed" : "denied") });
    }
    return results;
  }

  private table(id: string): Table {
    const table = this.schema.tables.find((t) => tableId(t) === id);
    if (!table) throw new UsageError(`${id} is not a table in the schemas looked at (${this.file.schemas.join(", ")})`);
    return table;
  }

  private checkFile(): void {
    for (const [id, t] of Object.entries(this.file.tables)) {
      const table = this.table(id);
      const entries = [...Object.entries(t.rows), ...Object.entries(t.inserts)].map(([n, r]) => [n, r.values] as const);
      for (const [n, values] of [...entries, ...Object.entries(t.updates).map(([n, u]) => [n, u.set] as const)])
        for (const column of Object.keys(values))
          if (!table.columns.some((c) => c.name === column)) throw new UsageError(`${id} ${n}: there is no column "${column}"`);
      if (Object.keys(t.rows).length > 0 && table.primaryKey.length === 0)
        throw new UsageError(`${id} has no primary key, so a test could not tell its rows apart`);
      for (const [n, r] of Object.entries(t.rows))
        for (const key of table.primaryKey)
          if (!Object.hasOwn(r.values, key)) throw new UsageError(`${id} ${n}: give a value for the primary key "${key}"`);
    }
  }

  private refuseRealData(): void {
    const full = Object.keys(this.file.tables)
      .map((id) => this.table(id))
      .find((t) => t.rowEstimate > MAX_ROWS);
    if (full)
      throw new UsageError(
        `Refused to run tests: ${tableId(full)} holds about ${Math.round(full.rowEstimate).toLocaleString("en-US")} rows, which looks like real data. ` +
          `Use a local or CI database. If this one is disposable, pass --allow-data`,
      );
  }

  /** Runs as the connecting user. Deferred constraints are checked at once, because there will never be a commit. */
  private async addRows(): Promise<void> {
    await this.db.query("set constraints all immediate");
    for (const [i, s] of this.file.seed.entries()) {
      const dot = s.table.indexOf(".");
      await this.add(`${ident(s.table.slice(0, dot))}.${ident(s.table.slice(dot + 1))}`, s.values, `seed ${i + 1} (${s.table})`);
    }
    const rows = Object.entries(this.file.tables).flatMap(([id, t]) =>
      Object.entries(t.rows).map(([row, r]) => ({ table: this.table(id), key: `${id} ${row}`, values: r.values })),
    );
    for (const { table, key, values } of rows) await this.add(nameOf(table), values, key);
    // The control for every "denied": each row is read back once all of them are in, so no test passes because its row was missing.
    for (const { table, key, values } of rows) {
      const found = await this.db.query<{ row: string }>(
        `select to_jsonb(t.*)::text as row from ${nameOf(table)} t where ${isRow(table)}`,
        [JSON.stringify(values)],
      );
      if (!found.rows[0]) throw new UsageError(`${key} was added but cannot be read back: a trigger removed it or changed its key`);
      this.stored.set(key, found.rows[0].row);
    }
  }

  private async add(target: string, values: RowValues, what: string): Promise<void> {
    const columns = columnsOf(values);
    let added: number | null;
    try {
      ({ rowCount: added } = columns
        ? await this.db.query(
            `insert into ${target} (${columns}) overriding system value select ${columns} from jsonb_populate_record(null::${target}, $1::jsonb)`,
            [JSON.stringify(values)],
          )
        : await this.db.query(`insert into ${target} default values`));
    } catch (err) {
      const { code, message } = fromPostgres(err);
      const hint = code === "42501" ? ". The connecting user must own the tables or bypass row level security" : "";
      throw new UsageError(`Could not add ${what}: ${message}${hint}`);
    }
    if (added !== 1) throw new UsageError(`Could not add ${what}: a trigger or rule skipped it`);
  }

  private async probe(test: TestCase): Promise<Probe> {
    const persona = this.file.personas[test.persona];
    if (!persona) throw new UsageError(`There is no persona ${test.persona}`);
    const table = this.table(test.table);
    const access = table.access.find((a) => a.role === persona.role);
    if (!access) throw new UsageError(`The role ${persona.role} was not looked at`);
    await this.db.query("savepoint test");
    try {
      await this.become(persona);
      if (test.command === "insert") return await this.insert(test, table);
      const stored = this.stored.get(`${test.table} ${test.row}`);
      if (stored === undefined) throw new UsageError(`${test.table} ${test.row} was not added`);
      if (test.command === "select") return await this.select(table, access, stored);
      const direct = await this.write(test, table, access, stored);
      if (direct.outcome !== "denied" || !access.granted[test.command]) return direct;
      await this.db.query("rollback to savepoint test");
      await this.become(persona);
      return (await this.withoutFilter(test, table, persona.role, stored)) ?? direct;
    } finally {
      // Also puts back the role and the claims. It fails only when the connection is gone, and then the attempt has thrown already.
      await this.db.query("rollback to savepoint test; release savepoint test").catch(() => undefined);
    }
  }

  private async become(persona: Persona): Promise<void> {
    const settings = {
      ...persona.settings,
      // Older versions of auth.uid() read this one first.
      "request.jwt.claim.sub": typeof persona.claims.sub === "string" ? persona.claims.sub : "",
      "request.jwt.claims": JSON.stringify({ role: persona.role, ...persona.claims }),
    };
    const set = Object.entries(settings).map(([key, value]) => `select set_config(${literal(key)}, ${literal(value)}, true)`);
    try {
      await this.db.query([...set, `set local role ${ident(persona.role)}`].join("; "));
    } catch (err) {
      throw new UsageError(`Could not act as ${persona.role}: ${fromPostgres(err).message}`);
    }
  }

  private async insert(test: TestCase, table: Table): Promise<Probe> {
    const columns = columnsOf(test.values ?? {});
    const probe = columns
      ? await this.statement(table, `insert into ${nameOf(table)} (${columns}) select ${columns} from ${record(table, "$1::jsonb")}`, [
          JSON.stringify(test.values),
        ])
      : await this.statement(table, `insert into ${nameOf(table)} default values`, []);
    // A policy that refuses an insert raises an error, so silence means something else swallowed it.
    return probe.outcome === "denied" && probe.detail === NO_ROW
      ? { outcome: "unclear", detail: "no row was added and no error raised: a trigger or rule skipped it" }
      : probe;
  }

  private async select(table: Table, access: Access, stored: string): Promise<Probe> {
    const readable = (c: string) => access.selectable.includes(c);
    if (access.selectable.length > 0 && !table.primaryKey.every(readable))
      return { outcome: "unclear", detail: `${access.role} may read some columns but not the primary key, so the row cannot be looked up` };
    return this.statement(table, `select 1 from ${nameOf(table)} t where ${isRow(table)}`, [stored]);
  }

  private async write(test: TestCase, table: Table, access: Access, stored: string): Promise<Probe> {
    if (test.command === "delete") return this.statement(table, `delete from ${nameOf(table)} t where ${isRow(table)}`, [stored]);
    if (test.values) {
      const set = Object.keys(test.values).map((c) => `${ident(c)} = (${record(table, "$2::jsonb")}).${ident(c)}`);
      return this.statement(table, `update ${nameOf(table)} t set ${set.join(", ")} where ${isRow(table)}`, [
        stored,
        JSON.stringify(test.values),
      ]);
    }
    // Writing a column's own value back asks the policies the same question as any update that leaves the row's owner alone.
    const free = table.columns.filter((c) => c.assignable).map((c) => c.name);
    const preferred = [...free.filter((c) => !table.primaryKey.includes(c)), ...free];
    const column = preferred.find((c) => access.updatable.includes(c)) ?? preferred[0];
    if (column === undefined) return { outcome: "unclear", detail: "the table has no column that can be updated" };
    return this.statement(table, `update ${nameOf(table)} t set ${ident(column)} = t.${ident(column)} where ${isRow(table)}`, [stored]);
  }

  /**
   * A statement with a WHERE must also pass the SELECT policies, so "no row matched" does not show that the write policies hold:
   * one that reads no column (update t set a = 1) is checked against them alone. Running that would touch the whole table, so
   * the policies' own conditions are evaluated for this one row instead, as the persona. Returns nothing if they refuse it too.
   */
  private async withoutFilter(test: TestCase, table: Table, role: string, stored: string): Promise<Probe | undefined> {
    const held = this.schema.roles.some((r) => r.name === role && heldToPolicies(table, r));
    const policies = table.policies.filter((p) => applies(p, role, test.command));
    const passes = async (pick: (p: Policy) => string | null, json: string, parameters: string[]) => {
      const of = (permissive: boolean) => policies.filter((p) => p.permissive === permissive).map((p) => `(${pick(p) ?? "true"})`);
      const condition = `(${of(true).join(" or ") || "false"}) and ${["true", ...of(false)].join(" and ")}`;
      const { rows } = await this.db.query<{ ok: boolean | null }>(
        `select (${condition}) as ok from ${record(table, json)} as ${ident(table.name)}`,
        parameters,
      );
      return rows[0]?.ok === true;
    };
    try {
      if (held && !(await passes((p) => p.using, "$1::jsonb", [stored]))) return undefined;
      const changed = [stored, JSON.stringify(test.values ?? {})];
      if (held && test.command === "update" && !(await passes((p) => p.check ?? p.using, "$1::jsonb || $2::jsonb", changed)))
        return undefined;
    } catch (err) {
      const { code, message } = fromPostgres(err);
      // Whoever may not call a function or read a table that the policy uses cannot do the write either.
      return code === "42501" ? undefined : { outcome: "unclear", detail: message };
    }
    const verb = test.command.toUpperCase();
    const detail = `the ${verb} policies let this row through: only a statement that reads a column (WHERE, RETURNING) is stopped`;
    // Being able to write only blindly is neither what "allowed" nor what "denied" means in the file.
    return { outcome: test.allow ? "denied" : "allowed", detail };
  }

  private async statement(table: Table, sql: string, parameters: string[]): Promise<Probe> {
    try {
      const { rowCount } = await this.db.query(sql, parameters);
      return rowCount === 1 ? { outcome: "allowed", detail: "reached the row" } : { outcome: "denied", detail: NO_ROW };
    } catch (err) {
      const { code, message, constraint, column, dataType, table: at } = fromPostgres(err);
      if (code === "42501") return { outcome: "denied", detail: message };
      // Postgres checks these after the policies, which had said yes by then.
      const keys = code === "23503" || code === "23505" || code === "23P01";
      const values = (code === "23502" || code === "23514") && at === table.name && !dataType && Boolean(constraint ?? column);
      return {
        outcome: "unclear",
        detail: keys || values ? `the policies let it through, then a constraint stopped it: ${message}` : message,
      };
    }
  }
}

const NO_ROW = "no row matched";
