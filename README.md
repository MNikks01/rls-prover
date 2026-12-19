# rls-prover

Tests Postgres row level security against rules you write down. You say who may do what in a short file, every person in it tries every command against the real policies, and everything is rolled back. Works with Supabase and with plain Postgres, on the command line and as a GitHub Action.

![rls-prover demo](docs/demo.gif)

```yaml
personas:
  ada: { role: authenticated, claims: { sub: "ada00000-0000-4000-8000-000000000001" } } # admin of team Red
  max: { role: authenticated, claims: { sub: "3a300000-0000-4000-8000-000000000002" } } # member of team Red
tables:
  public.projects:
    rows:
      Red project: { values: { id: 901, team_id: 901, name: Site }, select: [ada, max], update: [ada, max], delete: [ada] }
    updates:
      move it to Blue: { row: Red project, set: { team_id: 902 }, allow: [] }
```

Anyone you don't list is tested as denied, so `max` deleting the project fails the build without anyone writing that test. The full example is [examples/teams/rls.yml](examples/teams/rls.yml).

## What a pass shows

That this database gave the expected answer for these people, these rows and these commands. It is a test, not a proof about every possible row, and it says nothing about people, rows, functions or views that the file does not name. What makes a pass worth something:

- **Denied means a policy or a missing grant said no.** Each row is read back first, so a test can't pass because its row was missing. An error inside a policy, a timeout or a constraint is reported as `unclear` and fails.
- **Writes without a filter are checked.** An `UPDATE` with a `WHERE` must also pass the select policies, so a broken update policy can look safe. When a write is denied, the write policies are also evaluated on their own for that row. Supabase's API blocks updates without a filter by default; direct SQL does not.

## Commands

| Command          | What it does                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `init`           | Writes a starter `rls.yml` with your tables and columns                                                     |
| `matrix`         | Shows what each role can do with each table: no grant, blocked, by policy, every row                        |
| `check`          | Reports mistakes the catalog alone shows (below)                                                            |
| `test`           | `check`, then every test. `--json`, `--junit`, and a job summary on GitHub                                  |
| `suggest`        | Proposes edge cases into `rls.proposals.yml`: by Claude with `ANTHROPIC_API_KEY`, by fixed rules without it |
| `accept <id>...` | Moves proposals into `rls.yml`. Nothing proposed is tested or counts as a rule before that                  |

`check` reports tables with RLS off, policies on a table where RLS is off, an app role that owns its table, always-true policies, an `UPDATE` whose `WITH CHECK (true)` lets a row be given away, policies that trust `user_metadata`, views that skip the policies of the tables they read, and, as warnings, tables with no policy and roles that may `TRUNCATE`. Accept one with a reason under `ignore:`.

Exit codes: 0 passed, 1 a test or finding failed, 2 could not run, 130 interrupted. `--help` lists every option.

## Run

```bash
pnpm install && pnpm build
export DATABASE_URL=postgres://postgres:postgres@localhost:54322/postgres   # `supabase start`, or any local Postgres
node dist/cli.js init     # then add a row or two per table and say who may do what
node dist/cli.js test
```

Or try the sample app without installing anything: `docker compose run --rm prover test --allow-host db`.

In GitHub Actions, after a step that starts Postgres and applies your migrations:

```yaml
- uses: MNikks01/rls-prover@<commit sha>
  with:
    database-url: postgres://postgres:postgres@localhost:54322/postgres
    junit: rls.xml # optional; also file, working-directory, fail-on and allow-host
```

The action sets up Node 24, which stays the Node version for the steps after it.

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm lint && pnpm typecheck
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration tests skip without it
docker compose --profile cli build && docker compose up -d --wait db && scripts/smoke.sh
```

## Safety

- **Nothing is committed.** One connection, one transaction, a savepoint per test, and a rollback at the end. The program never sends `COMMIT`. If it is killed, the server rolls back, within about a second on Postgres 14 and later.
- **What a rollback does not undo:** sequence numbers move on, and a trigger that calls another system (`dblink`, an HTTP extension) has called it. Locks are held while it runs.
- **Not on a live database.** `test` runs only against this machine unless `--allow-host` names the host exactly, and refuses tables with more than about 10,000 rows unless `--allow-data` is given. The other commands open a read-only transaction.
- **No SQL in the rules file.** Values go to Postgres as parameters, names are quoted, and settings must look like `app.tenant_id`, so a rules file can't switch RLS off.
- **What Claude sees:** table, column and policy definitions, and your rules file without the claim values. Never a row from the database. Proposals that name an unknown person, row or column are dropped.
- **Output:** names from the database are escaped in the terminal, JUnit and the job summary. Error messages never include the connection string.
- **Image and CI:** non-root, read-only, all capabilities dropped. CI runs `pnpm audit`, lint, the circular-dependency check, typecheck, tests on real Postgres, the action against a good and a broken schema, the image smoke test and a Trivy scan. CodeQL and Dependabot are on.

## Tech

TypeScript (ESM, strict), `pg`, zod, `yaml`, the Anthropic TypeScript SDK, Vitest. No server and no frontend: it runs once and exits.

```
src/cli.ts                commands, options, exit codes
src/modules/introspect/   reads the catalog; what each role can do; findings
src/modules/expectations/ the rules file, and the tests it implies
src/modules/runner/       runs each test as its person, in a savepoint
src/modules/suggest/      proposals by Claude or fixed rules, and accepting them
src/modules/report/       terminal, JSON, JUnit, job summary
examples/teams/           a correct schema, its rules, and a script with five mistakes
```

**Limits and timeouts:** connect 5 s, statement 10 s, lock 3 s, the whole run 5 minutes, Claude 2 minutes with one retry, 50,000 tests per file. All but the last are in [.env.example](.env.example).

**Measured** on an M-series laptop, Postgres 17 in Docker, three runs each: a generated schema of 300 tables and 1,200 policies with four people makes 13,200 tests, which take 18 to 20 seconds and 200 MB. `matrix` and `check` on it take about 0.4 seconds. The sample app's 175 tests take 0.5 seconds. The same sample gives the same results on Supabase's own image (`supabase/postgres` 17.12), connected as its `postgres` user, which is not a superuser. `node scripts/large-schema.mjs` prints the generated schema, and its rules with `--rules`.

**Releases and rollback:** pin the action to a commit. To go back, pin the previous one: the tool keeps no state, and the rules file has a `version` that changes only if its format does. Images are tagged with the commit SHA. In CI, watch for exit code 2: nothing was tested.

## Compared with what exists

Supabase's [Security Advisor](https://supabase.com/docs/guides/database/database-advisors) covers most of what `check` finds and more, such as `SECURITY DEFINER` functions. Its [RLS Tester](https://supabase.com/changelog/45233-feature-preview-rls-tester) runs a query as a user in the dashboard, and [pgTAP](https://supabase.com/docs/guides/database/postgres/testing-row-level-security) can express any test you write by hand. This tool is for the part between them: the intent in one file, every combination generated from it, writes included, as a CI gate.

## Tradeoffs

- Rows can be tested only in tables with a primary key, and views are checked by definition only, not row by row.
- `SECURITY DEFINER` functions, `TRUNCATE`, Storage and Realtime rules are not tested. A trigger that raises its own error gives `unclear`.
- A plain update test writes one column's own value back. A trigger that guards a particular column needs an entry under `updates:`.
- Errors are not sent to an error tracker: a tool that runs against your database should not phone home.
- The quality of Claude's proposals has not been measured. The client is tested against a stand-in for the API.
