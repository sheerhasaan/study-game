-- =====================================================================
--  Margin: database setup for VIP status, admin portal and no-email accounts
--  Supabase dashboard -> SQL Editor -> New query -> paste STEP 1 -> Run.
--  Then paste STEP 2 in a NEW query -> Run.
--  Run this BEFORE deploying the new index.html / api files.
-- =====================================================================


-- ======================== STEP 1 (run first) ==========================

-- 1) Two new columns. Everyone starts as 'normal'. Nobody starts as admin.
alter table public.profiles
  add column if not exists status   text    not null default 'normal',
  add column if not exists is_admin boolean not null default false;

alter table public.profiles drop constraint if exists profiles_status_check;
alter table public.profiles add  constraint profiles_status_check check (status in ('normal', 'vip'));

-- 2) Keep the two people who already have Draw
update public.profiles set status = 'vip' where username in ('tayma', 'hasaan');

-- 3) Accounts that got stuck on "confirm your email" can now log in
update auth.users set email_confirmed_at = now() where email_confirmed_at is null;

-- 4) Lock the doors: the website can READ profiles but can never WRITE them,
--    so nobody can promote themselves to VIP or admin from the browser.
--    (Only the server, with the secret service-role key, can change status.)
revoke insert, update, delete on public.profiles from anon, authenticated;

-- 5) The user list the admin portal reads. Only the server's secret key can call it.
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

-- 6) Make YOURSELF the admin (change the username if it isn't yours)
update public.profiles set is_admin = true where username = 'hasaan';


-- ======================== STEP 2 (run second, in a new query) =========
-- Activity numbers for the portal + lets newly-made VIPs save their drawings.
-- This step assumes answers.user_id and drawings.user_id exist (the usual Supabase pattern).
-- If it fails with 'column "user_id" does not exist', nothing breaks: the portal just shows dashes.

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

-- Drawings used to be limited to two usernames. This lets ANY VIP (or admin) save them.
-- (Policies add up, so an older username-based policy can stay or be deleted later.)
drop policy if exists "vip can save drawings" on public.drawings;
create policy "vip can save drawings" on public.drawings
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (select 1 from public.profiles p
                where p.id = auth.uid() and (p.status = 'vip' or p.is_admin))
  );
