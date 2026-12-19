export const COMMANDS = ["select", "insert", "update", "delete"] as const;
export type Command = (typeof COMMANDS)[number];

export interface Policy {
  name: string;
  /** null means FOR ALL. */
  command: Command | null;
  permissive: boolean;
  /** The roles in scope that the policy applies to, through membership and PUBLIC too. */
  roles: string[];
  /** As written in CREATE POLICY ... TO. */
  to: string[];
  using: string | null;
  check: string | null;
}

export interface Column {
  name: string;
  type: string;
  notNull: boolean;
  hasDefault: boolean;
  /** Generated and GENERATED ALWAYS AS IDENTITY columns cannot be assigned. */
  assignable: boolean;
}

/** What one role may do with one table before any policy is looked at. */
export interface Access {
  role: string;
  /** The role owns the table and RLS is not forced, so policies do not apply to it. */
  owns: boolean;
  granted: Record<Command, boolean>;
  truncate: boolean;
  selectable: string[];
  updatable: string[];
}

export interface Table {
  oid: number;
  schema: string;
  name: string;
  rls: boolean;
  forced: boolean;
  /** Planner estimate, good enough to tell a test database from a live one. */
  rowEstimate: number;
  columns: Column[];
  primaryKey: string[];
  policies: Policy[];
  access: Access[];
}

export interface View {
  schema: string;
  name: string;
  materialized: boolean;
  /** security_invoker is on. */
  invoker: boolean;
  /** Roles in scope that may read it. */
  readers: string[];
  /** Tables with RLS on that it reads with rights the policies do not hold back. */
  bypasses: string[];
}

export interface Role {
  name: string;
  /** Superuser or BYPASSRLS. */
  bypass: boolean;
}

export interface Schema {
  server: string;
  roles: Role[];
  tables: Table[];
  views: View[];
}

export const tableId = (t: { schema: string; name: string }): string => `${t.schema}.${t.name}`;
