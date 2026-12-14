-- Mr Priceless CRM - Ads -> Forms: which clients have filter questions on their Meta lead form, the
-- form that's live, and what its leads turned into (Rocky, 14 Dec 2026: "I want form filtering to be made
-- clear on the CRM who we are doing it for what results they are getting what form we are running for
-- who very ideally this is all automated or if we have to fill it manually to clearly track this its ok";
-- he means questions on the Meta form that weed out bad leads).
--
-- client_meta_forms: every lead form on each client Page we can read, filled by sync-meta-leads'
--   client_check (once a day, and Check now on the page): name, status, when it was made, Meta's lead
--   counts (all time and last 30 days), whether it's set to Higher intent, and its questions
--   ([{ key, label, type, options: [{ key, value }] }]). Forms on a Page are replaced each check.
-- client_form_notes: what the team adds by hand per client - filtering on / off (else worked out from the
--   form), what we filter out, and the day filtering started (else the filter form's first day).
-- Team only (is_allowlisted), like client_meta_pages. Not in the realtime publication (the page loads it
-- itself). Prints nothing. Safe to re-run.

create table if not exists public.client_meta_forms (
  client_id uuid not null references public.clients(id) on delete cascade,
  form_id text not null,
  page_id text,
  name text,
  status text,
  created_time timestamptz,
  leads_count integer,
  leads_30d integer,
  higher_intent boolean,
  questions jsonb not null default '[]'::jsonb,
  checked_at timestamptz not null default now(),
  primary key (client_id, form_id)
);
create index if not exists client_meta_forms_page_idx on public.client_meta_forms (client_id, page_id);

create table if not exists public.client_form_notes (
  client_id uuid primary key references public.clients(id) on delete cascade,
  filtering text check (filtering in ('on', 'off')),
  note text,
  started_on date,
  updated_by text,
  updated_at timestamptz not null default now()
);

do $$
declare p record; t text;
begin
  foreach t in array array['client_meta_forms', 'client_form_notes'] loop
    execute format('alter table public.%I enable row level security', t);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    execute format('create policy "team only" on public.%I for all using (public.is_allowlisted()) with check (public.is_allowlisted())', t);
  end loop;
end $$;

revoke all on public.client_meta_forms from anon;
revoke all on public.client_form_notes from anon;

do $$ begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;
