-- Mr Priceless CRM - "Sweta's biggest constraints" (Rocky, 11 Dec 2026: "a section that only me and max will
-- ever have access to ... where we list out our employees biggest constraints and actions we can take to get
-- her past them"). One row per constraint: who it's about (person, 'sweta'), what's holding her back (title),
-- what it looks like day to day (detail), the actions to get her past it (actions: [{ id, text, who, done_at }]),
-- order (rank, lower = bigger) and when it was sorted (sorted_at). Only Rocky and Max can read or change it:
-- is_employee_manager() (sql/077) = allowlisted AND one of their logins. Nobody else on the team, no Lead Follow
-- Up / Dialler only / client portal login, and no anonymous key gets a single row. Not in the realtime
-- publication and not in the app's start-up load or saved cache (the page loads it itself). Prints nothing.
-- Safe to re-run.

create table if not exists public.staff_constraints (
  id uuid primary key default gen_random_uuid(),
  person text not null default 'sweta',
  title text not null,
  detail text,
  actions jsonb not null default '[]'::jsonb,
  rank double precision not null default 0,
  sorted_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by text
);
create index if not exists staff_constraints_person_idx on public.staff_constraints (person, rank);

do $$
declare p record;
begin
  alter table public.staff_constraints enable row level security;
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'staff_constraints' loop
    execute format('drop policy %I on public.staff_constraints', p.policyname);
  end loop;
  create policy "rocky and max only" on public.staff_constraints for all
    using (public.is_employee_manager()) with check (public.is_employee_manager());
end $$;

revoke all on public.staff_constraints from anon;

do $$ begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;
