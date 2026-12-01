-- Mr Priceless CRM - the business priority list (Max, 1 Dec 2026: "add tasks in order of priority
-- for the whole business to a list, and can change the position of tasks priority wise ... for each
-- item in the overall list we can click rocky or max to assign it ... we each have our own lists in
-- order of the priority of those items").
-- priorities: one row per item. `rank` orders the business list (lower = more important; the CRM
-- moves an item by giving it a rank between its new neighbours). Each person's own list is just
-- the open items assigned to them, in the same order. Ticking one off sets done_at / done_by and
-- remembers where it sat in the list (done_rank) for the points.
-- Run after 142. Safe to re-run.

create table if not exists priorities (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  note text,
  rank double precision not null default 0,
  assignee text,                        -- ASSIGNEES key: rocky | max (null = nobody yet)
  done_at timestamptz,
  done_by text,
  done_rank int,                        -- its place in the business list when it was ticked off
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists priorities_open on priorities (rank) where done_at is null;
create index if not exists priorities_done on priorities (done_at desc) where done_at is not null;

do $$
declare p record;
begin
  alter table public.priorities enable row level security;
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'priorities' loop
    execute format('drop policy %I on public.priorities', p.policyname);
  end loop;
  create policy "team only" on public.priorities for all using (public.is_allowlisted()) with check (public.is_allowlisted());
end $$;

-- Live, so a tick or a move shows on the other person's screen straight away.
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then return; end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'priorities') then
    alter publication supabase_realtime add table public.priorities;
  end if;
end $$;

do $$
begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;

select count(*) filter (where done_at is null) as open_items, count(*) filter (where done_at is not null) as done_items from priorities;
