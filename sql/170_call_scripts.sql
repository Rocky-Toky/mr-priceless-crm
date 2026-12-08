-- Mr Priceless CRM - the cold call script on Sales -> Script (Rocky, 9 Dec 2026: "we need the old cold call
-- script" ... "completely rebuild everything"). One row per script (id 'cold_call'): doc = the cards (steps,
-- detours, objections) and their words, as the Script page edits them (Rocky and Max, Edit script). Until
-- it's saved the page uses its built-in script. The team reads and saves it; Dialler only logins (sql/168)
-- read it. Not in the realtime publication (the page loads it when opened). Prints nothing. Safe to re-run.

create table if not exists public.call_scripts (
  id text primary key,
  doc jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by text
);

do $$
declare p record;
begin
  alter table public.call_scripts enable row level security;
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'call_scripts' loop
    execute format('drop policy %I on public.call_scripts', p.policyname);
  end loop;
  create policy "team only" on public.call_scripts for all using (public.is_allowlisted()) with check (public.is_allowlisted());
  if exists (select 1 from pg_proc where proname = 'is_dialler') then
    create policy "dialler read" on public.call_scripts for select using (public.is_dialler());
  end if;
end $$;

do $$ begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;
