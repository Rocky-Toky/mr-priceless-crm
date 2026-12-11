-- 176: Facebook lead IDs for leads that came in through GoHighLevel, so their
-- stages reach Meta too (Rocky, 11 Dec 2026: "put all of the GHL data into the
-- individual clients' [apps] ... and then make sure the conversion events fire
-- for them all so Meta can focus on getting the best leads").
--
-- * client_leads.meta_lead_id: the Meta (Facebook form) lead ID of a lead that
--   came in another way (GHL, typed in). sync-meta-leads fills it by matching
--   the client's Facebook form leads on phone / email (action capi_link, and
--   every 2-minute lead sync when it finds someone already in). Meta only
--   hands over form leads from the last 90 days, so older leads can't be linked.
-- * meta_crm_queue (sql/175) uses it when external_lead_id isn't 'meta:<id>'.
--   meta_crm_history_days() says how old a lead can be and still have its
--   stage sent: every lead (Rocky picked "Every GHL lead, dated today",
--   11 Dec 2026, over the 28 days Meta learns from best).
-- * The trigger also fires when a lead gets its Meta lead ID: it queues the raw
--   lead (at the time it came in, or now if that's over 6 days ago - Meta only
--   takes 7 days back) and the stage it's at now, dated now.
-- Safe to re-run.

alter table client_leads add column if not exists meta_lead_id text;
create index if not exists client_leads_meta_lead_id_idx on client_leads (client_id) where meta_lead_id is not null;

create or replace function public.meta_crm_history_days()
returns int
language sql
immutable
as $$ select 36500 $$;

create or replace function public.meta_crm_lead_id(l client_leads)
returns text
language sql
immutable
as $$
  select coalesce(substring(coalesce(l.external_lead_id, '') from '^meta:(\d{10,25})$'),
                  substring(coalesce(l.meta_lead_id, '') from '^(\d{10,25})$'));
$$;

-- Queue one event for a lead (nothing for leads without a Meta lead ID, unknown
-- stages, a stage already queued, or a stage on a lead older than the history window).
create or replace function public.meta_crm_queue(l client_leads, p_stage text, p_at timestamptz)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_meta text := public.meta_crm_lead_id(l);
  v_name text := public.meta_crm_event_name(p_stage);
begin
  if v_meta is null or v_name is null or l.client_id is null then return; end if;
  if p_stage <> 'lead' and coalesce(l.lead_created_at, l.created_at) < now() - make_interval(days => public.meta_crm_history_days()) then return; end if;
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
  v_linked boolean;
begin
  -- Never let this stop a lead from saving.
  begin
    if public.meta_crm_lead_id(new) is null then return new; end if;
    -- Just got its Meta lead ID (came in through GHL or by hand, matched later).
    v_linked := tg_op = 'UPDATE' and public.meta_crm_lead_id(old) is null;
    if tg_op = 'INSERT' then
      perform public.meta_crm_queue(new, 'lead', coalesce(new.lead_created_at, new.created_at));
    elsif v_linked then
      -- A minute before the stage below, so Meta sees them in order.
      perform public.meta_crm_queue(new, 'lead',
        case when coalesce(new.lead_created_at, new.created_at) > now() - interval '6 days'
             then coalesce(new.lead_created_at, new.created_at) else now() - interval '1 minute' end);
    end if;
    v_new := public.portal_lead_stage(new);
    v_old := case when tg_op = 'UPDATE' and not v_linked then public.portal_lead_stage(old) end;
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

select public.portal_lock_tables() as tables_closed_to_client_logins;

select
  (select count(*) from client_leads where meta_lead_id is not null) as leads_linked_to_meta,
  (select count(*) from client_leads where external_lead_id ~ '^meta:') as leads_from_meta;
