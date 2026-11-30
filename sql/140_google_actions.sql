-- Mr Priceless CRM - changes to Google Ads made from Ads → Google (Rocky, 30 Nov 2026: "the google
-- ads section where you edit everything there"). No Google developer token: the CRM queues each
-- change here, and the hourly Google Ads script (the same one that sends the numbers) asks for its
-- account's waiting changes with google_ads_todo(), makes them, and reports back with
-- google_ads_done(). Kinds: negative (block a search term as an exact negative on its campaign),
-- pause_keyword / enable_keyword (target = "<ad group id>~<criterion id>"), budget (target =
-- campaign id, value = new daily budget).
-- Run after 138. Safe to re-run.

create table if not exists google_actions (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  created_by text,
  customer_id text not null,
  kind text not null,                  -- negative | pause_keyword | enable_keyword | budget
  target text not null,
  label text,                          -- what the team saw (the term, keyword or campaign name)
  campaign text,                       -- campaign name (negatives go on it)
  value numeric,
  status text not null default 'waiting',  -- waiting | sent | done | failed | cancelled
  sent_at timestamptz,
  done_at timestamptz,
  error text
);
create index if not exists google_actions_todo on google_actions (customer_id, status);

alter table google_actions enable row level security;
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'google_actions' loop
    execute format('drop policy %I on public.google_actions', p.policyname);
  end loop;
end $$;
create policy "team only" on public.google_actions for all using (public.is_allowlisted()) with check (public.is_allowlisted());

-- The script asks for an account's waiting changes (they're marked sent; anything sent over 3 hours
-- ago without an answer is offered again).
create or replace function public.google_ads_todo(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_cid text := regexp_replace(coalesce(p->>'customer_id', ''), '\D', '', 'g'); v_out jsonb;
begin
  if coalesce(p->>'key', '') = '' or p->>'key' <> (select value from app_secrets where name = 'google_ads_sync_key') then
    return jsonb_build_object('ok', false, 'error', 'unknown key');
  end if;
  with todo as (
    update google_actions set status = 'sent', sent_at = now()
     where id in (select id from google_actions where customer_id = v_cid
                    and (status = 'waiting' or (status = 'sent' and sent_at < now() - interval '3 hours'))
                  order by created_at limit 100)
    returning id, kind, target, campaign, value)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'target', target, 'campaign', campaign, 'value', value)), '[]'::jsonb) into v_out from todo;
  return jsonb_build_object('ok', true, 'actions', v_out);
end $$;
revoke all on function public.google_ads_todo(jsonb) from public;
grant execute on function public.google_ads_todo(jsonb) to anon, authenticated;

-- The script reports what happened: { key, results: [{ id, ok, error }] }.
create or replace function public.google_ads_done(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb; n int := 0;
begin
  if coalesce(p->>'key', '') = '' or p->>'key' <> (select value from app_secrets where name = 'google_ads_sync_key') then
    return jsonb_build_object('ok', false, 'error', 'unknown key');
  end if;
  if jsonb_typeof(p->'results') <> 'array' then return jsonb_build_object('ok', false, 'error', 'no results'); end if;
  for r in select * from jsonb_array_elements(p->'results') limit 200 loop
    update google_actions set status = case when (r->>'ok')::boolean then 'done' else 'failed' end,
           done_at = now(), error = case when (r->>'ok')::boolean then null else left(coalesce(r->>'error', 'Google said no'), 300) end
     where id::text = r->>'id' and status = 'sent';
    if found then n := n + 1; end if;
  end loop;
  return jsonb_build_object('ok', true, 'updated', n);
end $$;
revoke all on function public.google_ads_done(jsonb) from public;
grant execute on function public.google_ads_done(jsonb) to anon, authenticated;

do $$
begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;

select (select count(*) from google_actions where status in ('waiting', 'sent')) as google_changes_waiting,
       (select count(*) from google_actions where status = 'done') as google_changes_done;
