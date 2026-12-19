-- Five mistakes that are easy to make and that no error message reports. Apply after schema.sql.

-- 1. "Let people edit their notes", with a check that accepts any new owner.
alter policy "owners only" on public.notes using (owner_id = (select auth.uid())) with check (true);

-- 2. A view made without security_invoker reads with its owner's rights.
create view public.invoice_totals as select team_id, sum(cents) as cents from public.invoices group by team_id;
grant select on public.invoice_totals to authenticated;

-- 3. The role is never checked, so any member can do what was meant for admins.
alter policy "admins manage members" on public.members using (team_id in (select public.my_teams()));

-- 4. "Filtering in the app is enough": people only see their own team's projects, but the update policy forgot the team.
alter policy "members edit live projects" on public.projects using (not archived) with check (true);

-- 5. A new table, and nobody thought of row level security.
create table public.audit_log (id int primary key, actor uuid, action text not null);
grant select, insert on public.audit_log to authenticated;
