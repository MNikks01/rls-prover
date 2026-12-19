import pg from "pg";
import { type Config } from "../config.js";
import { UsageError } from "./errors.js";

export type Db = pg.Client;
export const ident = (name: string): string => pg.escapeIdentifier(name);
export const literal = (value: string): string => pg.escapeLiteral(value);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** The host that the driver will really use: a ?host= parameter wins over the one in front of the path. */
export function targetHost(databaseUrl: string): string {
  // A URL without a host, such as postgres:///db?host=/tmp, does not parse on its own.
  const url = new URL(databaseUrl.replace(/^(postgres(?:ql)?:\/\/)(?=\/)/, "$1localhost"));
  return (url.searchParams.get("host") ?? url.hostname).toLowerCase() || "localhost";
}

/** Tests write (and roll back), so any database that is not on this machine has to be named on purpose. */
export function assertTestTarget(databaseUrl: string, allowHost: string | undefined): void {
  const host = targetHost(databaseUrl);
  if (LOOPBACK.has(host) || host.startsWith("/") || host === allowHost?.toLowerCase()) return;
  throw new UsageError(
    `Refused to run tests on ${host}: it is not this machine, so it may be a live database. Tests write rows and roll them back, ` +
      `but they still take locks, fire triggers and use up sequence numbers. Use a local or CI database. ` +
      `If this is a disposable one, pass --allow-host ${host}`,
  );
}

/** One connection, one transaction, always rolled back. Nothing in this program sends COMMIT. */
export async function withRollback<T>(config: Config, mode: "read only" | "read write", work: (db: Db) => Promise<T>): Promise<T> {
  const db = new pg.Client({
    connectionString: config.DATABASE_URL,
    connectionTimeoutMillis: config.DB_CONNECT_TIMEOUT_MS,
    application_name: "rls-prover",
  });
  // A lost connection also rejects the query in flight; without a listener it would crash the process instead.
  db.on("error", () => undefined);
  await db.connect();
  try {
    await db.query(`begin ${mode}`);
    await db.query(
      `set local statement_timeout = ${config.DB_STATEMENT_TIMEOUT_MS}; set local lock_timeout = ${config.DB_LOCK_TIMEOUT_MS}; ` +
        `set local idle_in_transaction_session_timeout = ${config.RUN_TIMEOUT_MS}`,
    );
    // Otherwise the server notices that an interrupted run is gone only once its statement ends, and holds its locks until then.
    await db.query("select set_config(name, '1000', true) from pg_settings where name = 'client_connection_check_interval'");
    return await work(db);
  } finally {
    // If the connection is gone, the server has rolled back already.
    await db.query("rollback").catch(() => undefined);
    await db.end().catch(() => undefined);
  }
}
