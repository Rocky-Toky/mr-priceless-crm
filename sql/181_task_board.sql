-- Mr Priceless CRM - Sweta's task board (Rocky, 22 Dec 2026: "make this its own kinda section for Sweta, she
-- also said she wanted something like trello the task manager to be able to use daily"). A Trello-style board:
-- lists (board_lists) left to right, and cards (board_cards) in them, both kept per person (person, 'sweta'), so
-- another person could get a board later. A card has a title, notes, a due date, labels (keys the app knows:
-- urgent / client / ads / admin / waiting / idea), a checklist ([{ id, text, done }]), an order in its list
-- (rank, lower = higher up), when it was ticked done (done_at) and when it was archived (archived_at).
-- A list can be a "done" list (is_done): moving a card into it ticks it.
-- The whole team can read and change them (is_allowlisted(), like every team table); Sweta has a normal team
-- login (Rocky's pick). Her constraints stay in staff_constraints (sql/177, Rocky and Max only). Both tables are
-- in the realtime publication, so a card Rocky or Max adds shows on her board straight away. Her four starting
-- lists are added once. Prints counts only. Safe to re-run.

create table if not exists public.board_lists (
  id uuid primary key default gen_random_uuid(),
  person text not null default 'sweta',
  name text not null,
  rank double precision not null default 0,
  is_done boolean not null default false,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists board_lists_person_idx on public.board_lists (person, rank);

create table if not exists public.board_cards (
  id uuid primary key default gen_random_uuid(),
  person text not null default 'sweta',
  list_id uuid not null references public.board_lists(id) on delete cascade,
  title text not null,
  notes text,
  due_date date,
  labels text[] not null default '{}',
  checklist jsonb not null default '[]'::jsonb,
  rank double precision not null default 0,
  done_at timestamptz,
  archived_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by text
);
create index if not exists board_cards_list_idx on public.board_cards (list_id, rank);
create index if not exists board_cards_person_idx on public.board_cards (person);

do $$
declare t text; p record;
begin
  foreach t in array array['board_lists', 'board_cards'] loop
    execute format('alter table public.%I enable row level security', t);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    execute format('create policy "team" on public.%I for all using (public.is_allowlisted()) with check (public.is_allowlisted())', t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;

-- Live: a card added by Rocky or Max shows on her board straight away.
do $$
declare t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then return; end if;
  foreach t in array array['board_lists', 'board_cards'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- Her starting lists, once (deleting or renaming them later sticks).
create table if not exists crm_migrations (key text primary key, ran_at timestamptz not null default now());
do $$
begin
  if not exists (select 1 from crm_migrations where key = '181_sweta_board_lists') then
    if not exists (select 1 from public.board_lists where person = 'sweta') then
      insert into public.board_lists (person, name, rank, is_done, created_by) values
        ('sweta', 'To do', 1, false, 'setup'),
        ('sweta', 'Today', 2, false, 'setup'),
        ('sweta', 'Doing', 3, false, 'setup'),
        ('sweta', 'Done', 4, true, 'setup');
    end if;
    insert into crm_migrations (key) values ('181_sweta_board_lists');
  end if;
end $$;

do $$ begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;

select (select count(*) from public.board_lists where person = 'sweta') as sweta_lists,
       (select count(*) from public.board_cards where person = 'sweta' and archived_at is null) as sweta_cards;
