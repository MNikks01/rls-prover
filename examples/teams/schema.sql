-- A small app for teams. The first part stands in for what a Supabase project already has.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema auth;
create table auth.users (id uuid primary key, email text unique);
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid $$;
grant usage on schema public, auth to anon, authenticated, service_role;

create table public.teams (id int primary key, name text not null);
create table public.members (
  team_id int references public.teams on delete cascade,
  user_id uuid references auth.users on delete cascade,
  role text not null default 'member' check (role in ('member', 'admin')),
  primary key (team_id, user_id)
);
create table public.projects (
  id int primary key,
  team_id int not null references public.teams on delete cascade,
  name text not null,
  archived boolean not null default false
);
create table public.notes (
  id bigint generated always as identity primary key,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  body text not null
);
create table public.invoices (id int primary key, team_id int not null references public.teams, cents int not null);
create table public.plans (id int primary key, name text not null, cents int not null);

-- Security definer, so that reading members inside its own policy does not recurse.
create function public.my_teams(roles text[] default '{member,admin}') returns setof int
  language sql stable security definer set search_path = ''
  as $$ select team_id from public.members where user_id = auth.uid() and role = any(roles) $$;

alter table public.teams enable row level security;
alter table public.members enable row level security;
alter table public.projects enable row level security;
alter table public.notes enable row level security;
alter table public.invoices enable row level security;
alter table public.plans enable row level security;

grant select, insert, update, delete on all tables in schema public to authenticated, service_role;
grant select on public.plans to anon;
revoke insert, update, delete on public.plans, public.invoices from authenticated;

create policy "members see their teams" on public.teams for select to authenticated using (id in (select public.my_teams()));
create policy "members see each other" on public.members for select to authenticated using (team_id in (select public.my_teams()));
create policy "admins manage members" on public.members for all to authenticated using (team_id in (select public.my_teams('{admin}')));
create policy "members see projects" on public.projects for select to authenticated using (team_id in (select public.my_teams()));
create policy "members add projects" on public.projects for insert to authenticated with check (team_id in (select public.my_teams()));
create policy "members edit live projects" on public.projects for update to authenticated
  using (team_id in (select public.my_teams()) and not archived) with check (team_id in (select public.my_teams()));
create policy "admins delete projects" on public.projects for delete to authenticated using (team_id in (select public.my_teams('{admin}')));
create policy "owners only" on public.notes for all to authenticated using (owner_id = (select auth.uid()));
create policy "admins see invoices" on public.invoices for select to authenticated using (team_id in (select public.my_teams('{admin}')));
create policy "prices are public" on public.plans for select to anon, authenticated using (true);

create view public.project_names with (security_invoker = true) as select id, team_id, name from public.projects;
grant select on public.project_names to authenticated;
