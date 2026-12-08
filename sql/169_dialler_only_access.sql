-- Mr Priceless CRM - what a Dialler only login (sql/168, e.g. Thor) gets back: just what Sales -> Dialler,
-- Meetings and Script need (Rocky, 9 Dec 2026: "Thor should only be able to view The Dialler, Meetings and
-- Script part nothing else in the CRM at all no pipeline no nothing").
--   read and change: dial_prospects, dial_log, call_activity, playbook_usage
--   read only:       playbooks, prospecting_regions, completed_verticals, team_focus, meetings,
--                    meeting_events, precall_settings, precall_nurture_steps, precall_nurture_sends
--   precall_messages: read, and mark replies read
--   contacts, deals: only the ones they made themselves (booking a meeting makes one of each)
--   tasks:           call-backs made from the Dialler (tasks with a prospect)
--   user_widget_state: their own rows
--   dialler_users:   their own row (the app's access check)
-- call_scripts (the Script page) is opened in sql/170. Everything else stays team only, and every Edge Function
-- refuses them except precall-meetings' meeting actions. Several earlier migrations re-make their tables'
-- policies on every deploy, so this runs after them. Prints nothing. Safe to re-run.

create or replace function public.is_dialler()
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1
    from auth.users u
    join public.dialler_users d on lower(d.email) = lower(u.email)
    where u.id = auth.uid()
      and u.email_confirmed_at is not null
  );
$$;
revoke all on function public.is_dialler() from public;
grant execute on function public.is_dialler() to authenticated, anon;

do $$
declare t text;
begin
  foreach t in array array['dial_prospects', 'dial_log', 'call_activity', 'playbook_usage'] loop
    if to_regclass('public.' || t) is null then continue; end if;
    execute format('drop policy if exists "dialler" on public.%I', t);
    execute format('create policy "dialler" on public.%I for all using (public.is_dialler()) with check (public.is_dialler())', t);
  end loop;
  foreach t in array array['playbooks', 'prospecting_regions', 'completed_verticals', 'team_focus', 'meetings', 'meeting_events',
                           'precall_settings', 'precall_nurture_steps', 'precall_nurture_sends', 'precall_messages'] loop
    if to_regclass('public.' || t) is null then continue; end if;
    execute format('drop policy if exists "dialler read" on public.%I', t);
    execute format('create policy "dialler read" on public.%I for select using (public.is_dialler())', t);
  end loop;
  if to_regclass('public.precall_messages') is not null then
    drop policy if exists "dialler mark read" on public.precall_messages;
    create policy "dialler mark read" on public.precall_messages for update using (public.is_dialler()) with check (public.is_dialler());
  end if;
  foreach t in array array['contacts', 'deals'] loop
    if to_regclass('public.' || t) is null then continue; end if;
    execute format('drop policy if exists "dialler own" on public.%I', t);
    execute format('create policy "dialler own" on public.%I for all using (public.is_dialler() and lower(created_by) = lower(auth.jwt() ->> %L)) with check (public.is_dialler() and lower(created_by) = lower(auth.jwt() ->> %L))', t, 'email', 'email');
  end loop;
  if to_regclass('public.tasks') is not null then
    drop policy if exists "dialler prospect tasks" on public.tasks;
    create policy "dialler prospect tasks" on public.tasks for all
      using (public.is_dialler() and prospect_id is not null) with check (public.is_dialler() and prospect_id is not null);
  end if;
  if to_regclass('public.user_widget_state') is not null then
    drop policy if exists "dialler own rows" on public.user_widget_state;
    create policy "dialler own rows" on public.user_widget_state for all
      using (user_id = auth.uid() and public.is_dialler()) with check (user_id = auth.uid() and public.is_dialler());
  end if;
  drop policy if exists "dialler sees themselves" on public.dialler_users;
  create policy "dialler sees themselves" on public.dialler_users for select
    using (public.is_dialler() and lower(email) = lower(auth.jwt() ->> 'email'));
end $$;
