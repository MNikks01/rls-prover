// Times the tool on a generated schema: node scripts/large-schema.mjs [tables] prints SQL, with --rules the matching rls.yml.
const tables = Number(process.argv[2] ?? 300);
const ids = Array.from({ length: tables }, (_, i) => String(i + 1).padStart(4, "0"));
const out = process.argv.includes("--rules")
  ? [
      "version: 1\npersonas:",
      "  anon: { role: anon }",
      ...["a", "b", "c"].map((p, i) => `  ${p}: { role: authenticated, claims: { sub: 00000000-0000-4000-8000-00000000000${i + 1} } }`),
      "tables:",
      ...ids.flatMap((n) => [
        `  public.t${n}:`,
        "    rows:",
        ...["a", "b", "c"].map(
          (p, i) =>
            `      row of ${p}: { values: { id: ${i + 1}, owner: "\${${p}.sub}" }, select: [${p}], update: [${p}], delete: [${p}] }`,
        ),
        `    inserts: { as a: { values: { id: 9, owner: "\${a.sub}" }, allow: [a] } }`,
        `    updates: { give to b: { row: row of a, set: { owner: "\${b.sub}" }, allow: [] } }`,
      ]),
    ]
  : ids.map(
      (n) => `create table t${n} (id int primary key, owner uuid not null, title text, body text, created_at timestamptz default now());
create index on t${n} (owner);
alter table t${n} enable row level security;
grant select, insert, update, delete on t${n} to authenticated;
create policy "read own" on t${n} for select to authenticated using (owner = (select auth.uid()));
create policy "add own" on t${n} for insert to authenticated with check (owner = (select auth.uid()));
create policy "change own" on t${n} for update to authenticated using (owner = (select auth.uid()));
create policy "remove own" on t${n} for delete to authenticated using (owner = (select auth.uid()));`,
    );
console.log(out.join("\n"));
