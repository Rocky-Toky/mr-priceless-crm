-- Mr Priceless CRM - Dialler only logins (Rocky, 9 Dec 2026: "Thor should only be able to view The Dialler,
-- Meetings and Script part nothing else in the CRM at all no pipeline no nothing").
-- dialler_users: logins that may only use Sales -> Dialler / Meetings / Script. They are never on the
-- allowlist (anyone in here is taken off it on every deploy), so is_allowlisted(), is_lead_caller() and
-- every Edge Function's allowlist check refuse them, like client portal logins (sql/112). What those three
-- pages need is given back to them separately (is_dialler()). Server only: RLS on, no policies here.
-- Thor: thor@mrpriceless.com, and his older gmail login if it's on the team list.
-- Prints counts only. Safe to re-run.

create table if not exists public.dialler_users (
  email text primary key,
  added_by text,
  created_at timestamptz not null default now()
);
alter table public.dialler_users enable row level security;

insert into public.dialler_users (email, added_by) values ('thor@mrpriceless.com', 'rocky')
on conflict (email) do nothing;
insert into public.dialler_users (email, added_by)
select lower(email), 'rocky' from public.allowlist where lower(email) = 'thrkamhadi810@gmail.com'
on conflict (email) do nothing;

do $$
declare n int;
begin
  delete from public.allowlist a using public.dialler_users d where lower(a.email) = lower(d.email);
  get diagnostics n = row_count;
  raise notice 'dialler only logins: % (taken off the full team list now: %)', (select count(*) from public.dialler_users), n;
end $$;

do $$ begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;
