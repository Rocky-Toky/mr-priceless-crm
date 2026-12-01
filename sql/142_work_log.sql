-- Mr Priceless CRM - the 30-minute work log (Rocky, 1 Dec 2026: "me and my business partner are
-- making an accountability system where we have to every 30 minutes log down what we did in those
-- 30 minutes so a big pop up should also come up if we haven't logged down what we did that locks
-- us from the CRM until we note it down").
-- work_log: one row per person per half hour (slot_start = the start of the half hour).
-- work_log_settings: each person's working hours (NZ time, minutes after midnight) and days
-- (0 = Sunday); the CRM only locks inside them, and never for half hours before `since`.
-- Run after 141. Safe to re-run.

create table if not exists work_log (
  id uuid primary key default gen_random_uuid(),
  who text not null,                    -- ASSIGNEES key: rocky | max
  slot_start timestamptz not null,
  note text not null,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (who, slot_start)
);
create index if not exists work_log_recent on work_log (slot_start desc);
-- What kind of work each half hour was (Rocky, 1 Dec 2026: "so we can track the data on the
-- categories and see how much time is spent on what"): calls | meetings | sales | clients | ads |
-- admin | break | off (WL_CATS in app.js). Older rows have none.
alter table work_log add column if not exists category text;

create table if not exists work_log_settings (
  who text primary key,
  on_ boolean not null default true,
  start_min int not null default 480,   -- 8:00am
  end_min int not null default 1080,    -- 6:00pm
  days int[] not null default '{1,2,3,4,5}',
  since timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
insert into work_log_settings (who) values ('rocky'), ('max') on conflict (who) do nothing;

do $$
declare t text; p record;
begin
  foreach t in array array['work_log', 'work_log_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    execute format('create policy "team only" on public.%I for all using (public.is_allowlisted()) with check (public.is_allowlisted())', t);
  end loop;
end $$;

-- Live, so each of you sees the other's half hours the moment they're logged.
do $$
declare t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then return; end if;
  foreach t in array array['work_log', 'work_log_settings'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;

select (select count(*) from work_log) as half_hours_logged, (select count(*) from work_log_settings) as people;
