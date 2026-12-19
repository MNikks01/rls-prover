import { type Db } from "../../lib/db.js";
import { UsageError } from "../../lib/errors.js";
import { type Access, type Column, type Command, type Policy, type Role, type Schema, type Table, type View } from "./model.js";

/** The roles Supabase's API uses. Other databases name theirs with --roles or through the file's personas. */
const API_ROLES = ["anon", "authenticated", "service_role"];

interface PolicyRow extends Policy {
  oid: number;
}
interface AccessRow extends Omit<Access, "granted">, Record<Command, boolean> {
  oid: number;
}

/** Reads the catalog only. `roles` undefined means whichever of Supabase's API roles exist. */
export async function introspect(db: Db, schemas: string[], roles?: string[]): Promise<Schema> {
  const found = await db.query<Role>(
    "select rolname::text as name, rolsuper or rolbypassrls as bypass from pg_roles where rolname = any($1) order by array_position($1, rolname::text)",
    [roles ?? API_ROLES],
  );
  const missing = roles?.filter((r) => !found.rows.some((f) => f.name === r)) ?? [];
  if (missing.length > 0) throw new UsageError(`No such role in this database: ${missing.join(", ")}`);
  if (found.rows.length === 0)
    throw new UsageError("This database has no anon or authenticated role. Name the roles to look at with --roles");
  const names = found.rows.map((r) => r.name);

  const known = await db.query<{ name: string }>("select nspname::text as name from pg_namespace where nspname = any($1)", [schemas]);
  const unknown = schemas.filter((s) => !known.rows.some((k) => k.name === s));
  if (unknown.length > 0) throw new UsageError(`No such schema in this database: ${unknown.join(", ")}`);

  const server = await db.query<{ version: string }>("select current_setting('server_version') as version");
  const tables = await db.query<Omit<Table, "columns" | "policies" | "access">>(
    `select c.oid::int8::float8 as oid, n.nspname::text as schema, c.relname::text as name, c.relrowsecurity as rls,
            c.relforcerowsecurity as forced, greatest(c.reltuples, 0)::float8 as "rowEstimate",
            coalesce((select array_agg(a.attname::text order by k.ord)
                        from pg_index i cross join unnest(i.indkey::int2[]) with ordinality k(attnum, ord)
                        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
                       where i.indrelid = c.oid and i.indisprimary), '{}') as "primaryKey"
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any($1) and c.relkind in ('r', 'p')
        and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
      order by 2, 3`,
    [schemas],
  );
  const oids = tables.rows.map((t) => t.oid);
  const columns = await db.query<Column & { oid: number }>(
    `select attrelid::int8::float8 as oid, attname::text as name, format_type(atttypid, atttypmod) as type, attnotnull as "notNull",
            atthasdef or attidentity <> '' as "hasDefault", attgenerated = '' and attidentity <> 'a' as assignable
       from pg_attribute where attrelid = any($1::oid[]) and attnum > 0 and not attisdropped order by attrelid, attnum`,
    [oids],
  );
  const policies = await db.query<PolicyRow>(
    `select p.polrelid::int8::float8 as oid, p.polname::text as name, p.polpermissive as permissive,
            case p.polcmd when 'r' then 'select' when 'a' then 'insert' when 'w' then 'update' when 'd' then 'delete' end as command,
            array(select r from unnest($2::text[]) r
                   where exists (select 1 from unnest(p.polroles) o
                                  where case when o = 0 then true else pg_has_role(r, o, 'usage') end)) as roles,
            array(select case when o = 0 then 'public' else pg_get_userbyid(o)::text end from unnest(p.polroles) o) as "to",
            pg_get_expr(p.polqual, p.polrelid) as using, pg_get_expr(p.polwithcheck, p.polrelid) as check
       from pg_policy p where p.polrelid = any($1::oid[]) order by p.polrelid, p.polname`,
    [oids, names],
  );
  const access = await db.query<AccessRow>(
    `select c.oid::int8::float8 as oid, r as role, pg_has_role(r, c.relowner, 'usage') and not c.relforcerowsecurity as owns,
            u and has_any_column_privilege(r, c.oid, 'select') as select, u and has_any_column_privilege(r, c.oid, 'insert') as insert,
            u and has_any_column_privilege(r, c.oid, 'update') as update, u and has_table_privilege(r, c.oid, 'delete') as delete,
            u and has_table_privilege(r, c.oid, 'truncate') as truncate, s.selectable, s.updatable
       from pg_class c cross join unnest($2::text[]) r
      cross join lateral (select has_schema_privilege(r, c.relnamespace, 'usage') as u) g
      cross join lateral (
            select coalesce(array_agg(attname::text order by attnum) filter (where u and has_column_privilege(r, c.oid, attnum, 'select')), '{}') as selectable,
                   coalesce(array_agg(attname::text order by attnum) filter (where u and has_column_privilege(r, c.oid, attnum, 'update')), '{}') as updatable
              from pg_attribute where attrelid = c.oid and attnum > 0 and not attisdropped) s
      where c.oid = any($1::oid[]) order by array_position($2, r)`,
    [oids, names],
  );
  const views = await db.query<View>(VIEWS, [schemas, names]);

  const byTable = <T extends { oid: number }>(rows: T[]) => Map.groupBy(rows, (r) => r.oid);
  const [cols, pols, acc] = [byTable(columns.rows), byTable(policies.rows), byTable(access.rows)];
  return {
    server: server.rows[0]?.version ?? "unknown",
    roles: found.rows,
    views: views.rows,
    tables: tables.rows.map((t) => ({
      ...t,
      columns: (cols.get(t.oid) ?? []).map(({ oid: _, ...c }) => c),
      policies: (pols.get(t.oid) ?? []).map(({ oid: _, ...p }) => p),
      access: (acc.get(t.oid) ?? []).map(({ oid: _, select, insert, update, delete: del, ...a }) => ({
        ...a,
        granted: { select, insert, update, delete: del },
      })),
    })),
  };
}

/**
 * Follows each view down to the tables it reads. A plain view reads with its owner's rights. A security_invoker view reads
 * with the rights of the person asking, also when it sits inside a plain view (null: the policies hold). Only inside a
 * materialized view is that someone else: its owner, who fills the copy.
 */
const VIEWS = `
  with recursive v as (
    select c.oid, n.nspname, c.relname, c.relkind, c.relowner, c.relkind = 'v' and coalesce(
             (select lower(split_part(o, '=', 2)) in ('true', 'on', '1', 'yes') from unnest(c.reloptions) o where o like 'security_invoker=%'), false) as invoker
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('v', 'm')),
  reads as (
    select distinct w.ev_class as view, d.refobjid as rel
      from pg_rewrite w join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = w.oid and d.refclassid = 'pg_class'::regclass
     where d.refobjid <> w.ev_class),
  walk as (
    select v.oid as top, v.oid as at, case when v.relkind = 'm' then v.relowner end as asker, case when not v.invoker then v.relowner end as runs_as from v where v.nspname = any($1)
    union
    select k.top, r.rel, case when v.relkind = 'm' then v.relowner else k.asker end,
           case when v.oid is null then k.runs_as when v.invoker then k.asker else v.relowner end
      from walk k join reads r on r.view = k.at left join v on v.oid = r.rel)
  select v.nspname::text as schema, v.relname::text as name, v.relkind = 'm' as materialized, v.invoker,
         array(select r from unnest($2::text[]) r where has_schema_privilege(r, v.nspname, 'usage') and has_any_column_privilege(r, v.oid, 'select')) as readers,
         array(select distinct tn.nspname || '.' || t.relname from walk k join pg_class t on t.oid = k.at join pg_namespace tn on tn.oid = t.relnamespace
                 join pg_roles o on o.oid = k.runs_as
                where k.top = v.oid and t.relkind in ('r', 'p') and t.relrowsecurity
                  and (o.rolsuper or o.rolbypassrls or (pg_has_role(o.oid, t.relowner, 'usage') and not t.relforcerowsecurity)) order by 1) as bypasses
    from v where v.nspname = any($1)
     and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = v.oid and d.deptype = 'e')
   order by 1, 2`;
