-- 175: Conversions API for CRM (Rocky, 11 Dec 2026: "setup conversation API for
-- all our clients using their client portal"). Every time a Meta lead moves on
-- in a client's app (their Pipeline), the move is sent back to Meta, so Meta
-- learns which leads turn into site visits, quotes and won jobs.
--
-- * clients.meta_dataset_id: the client's Meta dataset (pixel) the events go
--   to. Set on the client's Edit details form ("Find or make it" asks
--   sync-meta-leads action capi_setup to find the ad account's dataset, or
--   make one). Nothing is sent for a client without one.
-- * meta_crm_events: one row per lead per stage, queued by the trigger below
--   for leads that came from a Meta lead form (external_lead_id 'meta:<id>'):
--   'lead' (the raw lead, at the time it came in) and then every stage it
--   reaches in their app (portal_lead_stage, the stage the client sees).
--   A stage is only sent once per lead.
-- * pg_cron 'meta-crm-events' (every 10 minutes, only while something is
--   waiting for a client with a dataset) runs sync-meta-leads action
--   capi_send, which sends them to Meta and marks them sent / failed.
--   Meta only takes events up to 7 days old, so older ones are skipped.
-- Team-only read; written by the trigger and the function. Safe to re-run.

alter table clients add column if not exists meta_dataset_id text;

create table if not exists meta_crm_events (
  id bigserial primary key,
  client_id uuid not null references clients(id) on delete cascade,
  lead_id uuid not null references client_leads(id) on delete cascade,
  meta_lead_id text not null,
  stage text not null,                      -- 'lead' or a portal stage key
  event_name text not null,                 -- what Meta shows, e.g. "Site visit booked"
  event_time timestamptz not null default now(),
  value numeric,                            -- job value on "Job won"
  status text not null default 'waiting',   -- waiting / sent / failed / skipped
  tries int not null default 0,
  error text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  unique (lead_id, stage)
);
create index if not exists meta_crm_events_waiting on meta_crm_events (client_id, event_time) where status = 'waiting';
alter table meta_crm_events enable row level security;
drop policy if exists "team can see" on meta_crm_events;
create policy "team can see" on meta_crm_events for select using (public.is_allowlisted());

-- The names Meta sees for each stage (Events Manager lists them as events).
create or replace function public.meta_crm_event_name(p_stage text)
returns text
language sql
immutable
as $$
  select case p_stage
    when 'lead' then 'Lead'
    when 'no_answer' then 'Did not answer'
    when 'call_scheduled' then 'Follow up'
    when 'site_visit' then 'Site visit booked'
    when 'quote_to_send' then 'Quote to send'
    when 'quote_sent' then 'Quote sent'
    when 'won' then 'Job won'
    when 'lost' then 'Job lost'
    when 'not_qualified' then 'Not qualified'
    when 'nurture' then 'Nurture'
  end;
$$;

-- Queue one event for a lead (does nothing for non-Meta leads, unknown stages or a stage already queued).
create or replace function public.meta_crm_queue(l client_leads, p_stage text, p_at timestamptz)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_meta text := substring(coalesce(l.external_lead_id, '') from '^meta:(\d{10,25})$');
  v_name text := public.meta_crm_event_name(p_stage);
begin
  if v_meta is null or v_name is null or l.client_id is null then return; end if;
  insert into meta_crm_events (client_id, lead_id, meta_lead_id, stage, event_name, event_time, value)
  values (l.client_id, l.id, v_meta, p_stage, v_name, coalesce(p_at, now()),
          case when p_stage = 'won' then nullif(coalesce(case when l.ghl_status = 'won' then l.ghl_value end, l.job_value), 0) end)
  on conflict (lead_id, stage) do nothing;
end $$;
revoke all on function public.meta_crm_queue(client_leads, text, timestamptz) from public, anon, authenticated;

create or replace function public.client_leads_meta_crm()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_new text;
  v_old text;
begin
  -- Never let this stop a lead from saving.
  begin
    if coalesce(new.external_lead_id, '') !~ '^meta:' then return new; end if;
    if tg_op = 'INSERT' then
      perform public.meta_crm_queue(new, 'lead', coalesce(new.lead_created_at, new.created_at));
    end if;
    v_new := public.portal_lead_stage(new);
    v_old := case when tg_op = 'UPDATE' then public.portal_lead_stage(old) end;
    if v_new is not null and v_new <> 'new' and v_new is distinct from v_old then
      perform public.meta_crm_queue(new, v_new, now());
    end if;
  exception when others then
    raise warning 'meta crm event not queued: %', sqlerrm;
  end;
  return new;
end $$;
drop trigger if exists client_leads_meta_crm on client_leads;
create trigger client_leads_meta_crm after insert or update on client_leads
  for each row execute function public.client_leads_meta_crm();

-- Once: queue the last 7 days of Meta leads (Meta takes up to 7 days back), so
-- each client's dataset starts with real history the day it's set.
do $$
begin
  if not exists (select 1 from crm_migrations where key = '175_meta_crm_backfill') then
    perform public.meta_crm_queue(l, 'lead', coalesce(l.lead_created_at, l.created_at))
      from client_leads l
     where l.external_lead_id ~ '^meta:' and coalesce(l.lead_created_at, l.created_at) > now() - interval '7 days';
    perform public.meta_crm_queue(l, public.portal_lead_stage(l), coalesce(l.client_stage_at, now()))
      from client_leads l
     where l.external_lead_id ~ '^meta:' and coalesce(l.lead_created_at, l.created_at) > now() - interval '7 days'
       and coalesce(public.portal_lead_stage(l), 'new') <> 'new';
    insert into crm_migrations (key) values ('175_meta_crm_backfill');
  end if;
end $$;

select cron.unschedule('meta-crm-events')
where exists (select 1 from cron.job where jobname = 'meta-crm-events');
select cron.schedule(
  'meta-crm-events',
  '4-59/10 * * * *',
  $$
  select net.http_post(
    url := 'https://chaexdenosljtdwuyjnw.supabase.co/functions/v1/sync-meta-leads',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer sb_publishable_2FnHNV8THv1QUrFumCzu4A_WyCD9UH_',
      'x-cron-secret', (select value from public.app_secrets where name = 'inbound_cron_secret')
    ),
    body := '{"action":"capi_send"}'::jsonb,
    timeout_milliseconds := 110000
  )
  where exists (select 1 from public.meta_crm_events e join public.clients c on c.id = e.client_id
                 where e.status = 'waiting' and coalesce(c.meta_dataset_id, '') <> '');
  $$
);
select public.portal_lock_tables() as tables_closed_to_client_logins;

select
  (select count(*) from meta_crm_events) as crm_events_queued,
  (select count(*) from meta_crm_events where status = 'sent') as crm_events_sent,
  (select count(*) from clients where coalesce(meta_dataset_id, '') <> '') as clients_with_dataset;
