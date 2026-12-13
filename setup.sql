-- =====================================================================
--  Margin: complete database setup (safe to run more than once)
--  Supabase dashboard -> SQL Editor -> New query -> paste ALL of this -> Run.
--  If it warns about "destructive operations" (it drops and re-creates its own
--  policies), click "Run this query". It never deletes your data.
-- =====================================================================


-- ===== PART 0: the game's tables, permissions and the leaderboard =====

grant usage on schema public to anon, authenticated;

-- profiles: every logged-in person can read ONLY their own row
grant select on public.profiles to authenticated;
alter table public.profiles enable row level security;
drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles
  for select to authenticated using (id = auth.uid());

-- the three game tables (created only if they don't exist yet)
create table if not exists public.answers (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  topic      text, tag text, question text, chosen int,
  correct    boolean not null default false,
  points     int     not null default 0,
  created_at timestamptz not null default now()
);
create table if not exists public.flags (
  id         bigint generated always as identity primary key,
  user_id    uuid default auth.uid() references auth.users(id) on delete cascade,
  topic      text, question text,
  created_at timestamptz not null default now()
);
create table if not exists public.drawings (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  subject    text, analysis jsonb, thumb text,
  created_at timestamptz not null default now()
);

-- if these tables already existed, make sure user_id fills itself in
do $$
declare t text;
begin
  foreach t in array array['answers', 'flags', 'drawings'] loop
    if exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = t and column_name = 'user_id') then
      execute format('alter table public.%I alter column user_id set default auth.uid()', t);
    end if;
  end loop;
end $$;

-- everybody sees only their own rows
alter table public.answers  enable row level security;
alter table public.flags    enable row level security;
alter table public.drawings enable row level security;

drop policy if exists "own answers read"   on public.answers;
drop policy if exists "own answers insert" on public.answers;
drop policy if exists "own flags insert"   on public.flags;
drop policy if exists "own drawings read"  on public.drawings;
create policy "own answers read"   on public.answers  for select to authenticated using (user_id = auth.uid());
create policy "own answers insert" on public.answers  for insert to authenticated with check (user_id = auth.uid());
create policy "own flags insert"   on public.flags    for insert to authenticated with check (user_id = auth.uid());
create policy "own drawings read"  on public.drawings for select to authenticated using (user_id = auth.uid());

grant select, insert on public.answers  to authenticated;
grant insert         on public.flags    to authenticated;
grant select, insert on public.drawings to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- the leaderboard (reads everyone's points, but returns only names + totals)
drop function if exists public.leaderboard();
create function public.leaderboard()
returns table (avatar text, username text, points bigint)
language sql stable security definer set search_path = public as $$
  select p.avatar::text, p.username::text, coalesce(sum(a.points), 0)::bigint as points
  from public.profiles p
  join public.answers a on a.user_id = p.id
  group by p.id, p.avatar, p.username
  order by points desc, p.username
  limit 20
$$;
revoke all on function public.leaderboard() from public, anon;
grant execute on function public.leaderboard() to authenticated;


-- ===== PART 1: VIP status, admin flag, locked-down profiles =====

-- Two new columns. Everyone starts as 'normal'. Nobody starts as admin.
alter table public.profiles
  add column if not exists status   text    not null default 'normal',
  add column if not exists is_admin boolean not null default false;

alter table public.profiles drop constraint if exists profiles_status_check;
alter table public.profiles add  constraint profiles_status_check check (status in ('normal', 'vip'));

-- Accounts that got stuck on "confirm your email" can log in now
update auth.users set email_confirmed_at = now() where email_confirmed_at is null;

-- Lock the doors: the website can READ profiles but can never WRITE them,
-- so nobody can promote themselves to VIP or admin from the browser.
revoke insert, update, delete on public.profiles from anon, authenticated;

-- The user list the admin portal reads. Only the server's secret key can call it.
create or replace function public.admin_users()
returns table (id uuid, username text, avatar text, status text, is_admin boolean,
               created_at timestamptz, last_sign_in_at timestamptz)
language sql security definer set search_path = public, auth as $$
  select p.id, p.username::text, p.avatar::text, p.status, p.is_admin, u.created_at, u.last_sign_in_at
  from public.profiles p
  join auth.users u on u.id = p.id
  order by u.created_at desc
$$;
revoke all on function public.admin_users() from public, anon, authenticated;
grant execute on function public.admin_users() to service_role;


-- ===== PART 2: admin activity numbers + VIP-only drawing saves =====

create or replace function public.admin_activity()
returns table (user_id uuid, answers bigint, correct bigint, points bigint,
               last_answer_at timestamptz, drawings bigint)
language sql security definer set search_path = public as $$
  select p.id,
         count(a.user_id),
         count(a.user_id) filter (where a.correct),
         coalesce(sum(a.points), 0)::bigint,
         max(a.created_at),
         (select count(*) from public.drawings d where d.user_id = p.id)
  from public.profiles p
  left join public.answers a on a.user_id = p.id
  group by p.id
$$;
revoke all on function public.admin_activity() from public, anon, authenticated;
grant execute on function public.admin_activity() to service_role;

-- Only VIPs (and admins) may save drawings
drop policy if exists "vip can save drawings" on public.drawings;
create policy "vip can save drawings" on public.drawings
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (select 1 from public.profiles p
                where p.id = auth.uid() and (p.status = 'vip' or p.is_admin))
  );


-- ===== PART 3: make YOURSELF the admin and keep the original VIPs =====
-- (change the names if needed; sign up on the site first so the accounts exist)
update public.profiles set status   = 'vip' where username in ('tayma', 'hasaan');
update public.profiles set is_admin = true  where username = 'hasaan';
