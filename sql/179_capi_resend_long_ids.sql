-- 179: Conversions API - send again the lead stage events whose Facebook lead ID got rounded
-- (Rocky, 14 Dec 2026: "is conversation API between the CRM and Meta setup properly").
-- Until 14 Dec 2026 22:32 UTC, sync-meta-leads put lead_id into Meta's request as a JavaScript
-- number. A number can't hold an ID over 9007199254740991 exactly, so for those leads Meta got a
-- slightly different ID and couldn't match the event to the lead. The function now sends the exact
-- digits (eventsBody, PR 507).
-- Once (crm_migrations key 179_capi_resend_long_ids): every event like that which is still inside
-- Meta's 7-day limit goes back to waiting, and the next send (every 10 minutes) sends it with the
-- exact ID. Older ones can't be sent again (Meta drops them) and are left as they are.
-- Prints counts only. Safe to re-run.

create table if not exists crm_migrations (key text primary key, ran_at timestamptz not null default now());

do $$
begin
  if not exists (select 1 from crm_migrations where key = '179_capi_resend_long_ids') then
    update meta_crm_events
       set status = 'waiting', tries = 0, error = null, sent_at = null
     where status = 'sent'
       and sent_at < timestamptz '2026-12-14 22:32:17+00'
       and (length(meta_lead_id) > 16 or (length(meta_lead_id) = 16 and meta_lead_id > '9007199254740991'))
       and event_time > now() - interval '6 days 22 hours';
    insert into crm_migrations (key) values ('179_capi_resend_long_ids');
  end if;
end $$;

select
  (select count(*) from meta_crm_events
    where status = 'waiting'
      and (length(meta_lead_id) > 16 or (length(meta_lead_id) = 16 and meta_lead_id > '9007199254740991'))) as long_ids_waiting_to_resend,
  (select count(*) from meta_crm_events
    where status = 'sent' and sent_at < timestamptz '2026-12-14 22:32:17+00'
      and (length(meta_lead_id) > 16 or (length(meta_lead_id) = 16 and meta_lead_id > '9007199254740991'))) as long_ids_too_old_to_resend;
