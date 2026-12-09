-- Mr Priceless CRM - Dialler leads given to a cold caller (Rocky, 9 Dec 2026: "Assign all the Hvac leads to Thor
-- and allow me to assign all the leads to him he should onyl ever see the leads I specfically assign to him").
-- dial_prospects.assigned_to = the team member a lead was given to (an ASSIGNEES key, the same as
-- dialler_users.person, e.g. 'thor'); empty = the team's. The team gives leads from the Dialler ("Give to Thor"),
-- a lead's Edit form or the import pop-up ("Who calls them").
-- A Dialler only login (sql/168) now only gets the leads given to them: dial_prospects where assigned_to is their
-- person, and only the dial_log rows and Dialler call-back tasks of those leads. These policies replace sql/169's
-- for those three tables (169 no longer makes them). The team still sees and changes everything.
-- Once (crm_migrations key 172_hvac_to_thor): every HVAC lead nobody has been given goes to Thor.
-- Prints counts only. Run after 171. Safe to re-run.

alter table public.dial_prospects add column if not exists assigned_to text;
create index if not exists dial_prospects_assigned on public.dial_prospects (assigned_to) where assigned_to is not null;

-- Which person a Dialler only login is (null for everyone else).
create or replace function public.dialler_person()
returns text
language sql
stable
security definer
set search_path = public, auth
as $$
  select nullif(trim(d.person), '')
  from auth.users u
  join public.dialler_users d on lower(d.email) = lower(u.email)
  where u.id = auth.uid()
    and u.email_confirmed_at is not null
  limit 1;
$$;
revoke all on function public.dialler_person() from public;
grant execute on function public.dialler_person() to authenticated, anon;

-- Whether this lead was given to the Dialler only login asking.
create or replace function public.dial_given_to_me(p_prospect uuid)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select p_prospect is not null and exists (
    select 1 from public.dial_prospects x
    where x.id = p_prospect
      and x.assigned_to is not null
      and x.assigned_to = public.dialler_person()
  );
$$;
revoke all on function public.dial_given_to_me(uuid) from public;
grant execute on function public.dial_given_to_me(uuid) to authenticated, anon;

do $$
begin
  drop policy if exists "dialler" on public.dial_prospects;
  drop policy if exists "dialler given" on public.dial_prospects;
  create policy "dialler given" on public.dial_prospects for all
    using (public.is_dialler() and assigned_to is not null and assigned_to = public.dialler_person())
    with check (public.is_dialler() and assigned_to is not null and assigned_to = public.dialler_person());
  if to_regclass('public.dial_log') is not null then
    drop policy if exists "dialler" on public.dial_log;
    drop policy if exists "dialler given" on public.dial_log;
    create policy "dialler given" on public.dial_log for all
      using (public.is_dialler() and public.dial_given_to_me(prospect_id))
      with check (public.is_dialler() and public.dial_given_to_me(prospect_id));
  end if;
  if to_regclass('public.tasks') is not null then
    drop policy if exists "dialler prospect tasks" on public.tasks;
    drop policy if exists "dialler given" on public.tasks;
    create policy "dialler given" on public.tasks for all
      using (public.is_dialler() and public.dial_given_to_me(prospect_id))
      with check (public.is_dialler() and public.dial_given_to_me(prospect_id));
  end if;
end $$;

-- Once: every HVAC lead nobody has been given goes to Thor (Rocky asked, 9 Dec 2026).
do $$
begin
  if exists (select 1 from public.crm_migrations where key = '172_hvac_to_thor') then return; end if;
  update public.dial_prospects set assigned_to = 'thor'
   where assigned_to is null
     and coalesce(industry, '') ~* '(^|[^a-z])hvac([^a-z]|$)';
  insert into public.crm_migrations (key) values ('172_hvac_to_thor') on conflict (key) do nothing;
end $$;

select (select count(*) from public.dial_prospects where coalesce(industry, '') ~* '(^|[^a-z])hvac([^a-z]|$)') as hvac_leads,
       (select count(*) from public.dial_prospects where coalesce(industry, '') ~* '(^|[^a-z])hvac([^a-z]|$)' and assigned_to = 'thor') as hvac_given_to_thor,
       (select count(*) from public.dial_prospects where assigned_to = 'thor') as given_to_thor_in_all,
       (select count(*) from public.dial_prospects where assigned_to is null and coalesce(industry, '') ~* 'heat ?pump|air ?con') as heat_pump_or_aircon_leads_not_given,
       (select count(*) from public.dial_prospects p
         where p.assigned_to is null
           and lower(coalesce(p.created_by, '')) in (select lower(email) from public.dialler_users)) as added_by_thor_not_given,
       (select count(*) from pg_policies where schemaname = 'public' and policyname = 'dialler given') as dialler_given_policies;
