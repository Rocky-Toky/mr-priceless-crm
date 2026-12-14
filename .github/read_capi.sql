-- Read-only report for the read_capi workflow input (printed encrypted).
-- Per client: Meta ad account / dataset, how their leads came in, the Conversions API
-- events queued / sent, and any Meta lead whose stage wasn't queued. Plus the auto-send job.
select json_build_object(
  'clients', (
    select coalesce(json_agg(json_build_object(
      'name', c.name, 'stage', c.stage, 'is_test', c.is_test,
      'ad_account', c.meta_ad_account_id, 'dataset', c.meta_dataset_id,
      'pages', (select coalesce(json_agg(json_build_object('page', p.page_name, 'can_read', p.can_read, 'forms', p.forms, 'meta_leads_30d', p.meta_leads_30d, 'error', p.error, 'checked_at', p.checked_at)), '[]'::json) from client_meta_pages p where p.client_id = c.id),
      'page_sync', (select coalesce(json_agg(json_build_object('first_ok', s.first_ok_at, 'last_ok', s.last_ok_at)), '[]'::json) from client_meta_page_sync s where s.client_id = c.id),
      'leads_7d_by_source', (select coalesce(json_object_agg(s, n), '{}'::json) from (select coalesce(l.source, '?') as s, count(*) as n from client_leads l where l.client_id = c.id and coalesce(l.lead_created_at, l.created_at) > now() - interval '7 days' group by 1) x),
      'leads_30d_by_source', (select coalesce(json_object_agg(s, n), '{}'::json) from (select coalesce(l.source, '?') as s, count(*) as n from client_leads l where l.client_id = c.id and coalesce(l.lead_created_at, l.created_at) > now() - interval '30 days' group by 1) x),
      'meta_leads_7d_by_stage', (select coalesce(json_object_agg(s, n), '{}'::json) from (select coalesce(public.portal_lead_stage(l), '?') as s, count(*) as n from client_leads l where l.client_id = c.id and l.external_lead_id ~ '^meta:' and coalesce(l.lead_created_at, l.created_at) > now() - interval '7 days' group by 1) x),
      'meta_leads_7d_no_lead_event', (select count(*) from client_leads l where l.client_id = c.id and l.external_lead_id ~ '^meta:' and coalesce(l.lead_created_at, l.created_at) > now() - interval '7 days' and not exists (select 1 from meta_crm_events e where e.lead_id = l.id and e.stage = 'lead')),
      'meta_leads_7d_stage_not_queued', (select count(*) from client_leads l where l.client_id = c.id and l.external_lead_id ~ '^meta:' and coalesce(l.lead_created_at, l.created_at) > now() - interval '7 days' and coalesce(public.portal_lead_stage(l), 'new') <> 'new' and public.meta_crm_event_name(public.portal_lead_stage(l)) is not null and not exists (select 1 from meta_crm_events e where e.lead_id = l.id and e.stage = public.portal_lead_stage(l))),
      'events', (select coalesce(json_object_agg(status, n), '{}'::json) from (select status, count(*) as n from meta_crm_events e where e.client_id = c.id group by 1) x),
      'sent_by_stage', (select coalesce(json_object_agg(event_name, n), '{}'::json) from (select event_name, count(*) as n from meta_crm_events e where e.client_id = c.id and status = 'sent' group by 1) y),
      'last_queued', (select max(created_at) from meta_crm_events e where e.client_id = c.id),
      'last_sent', (select max(sent_at) from meta_crm_events e where e.client_id = c.id),
      'last_error', (select max(error) from meta_crm_events e where e.client_id = c.id and error is not null)
    ) order by c.name), '[]'::json)
    from clients c where coalesce(c.meta_ad_account_id, '') <> '' or coalesce(c.meta_dataset_id, '') <> ''),
  'job', (select json_build_object('schedule', j.schedule, 'active', j.active) from cron.job j where j.jobname = 'meta-crm-events'),
  'job_runs', (select coalesce(json_agg(json_build_object('status', d.status, 'start', d.start_time, 'msg', left(coalesce(d.return_message, ''), 120)) order by d.start_time desc), '[]'::json)
               from (select * from cron.job_run_details d where d.jobid = (select jobid from cron.job where jobname = 'meta-crm-events') order by d.start_time desc limit 12) d),
  'events_total', (select coalesce(json_object_agg(status, n), '{}'::json) from (select status, count(*) as n from meta_crm_events group by 1) x),
  'events_last_24h_queued', (select count(*) from meta_crm_events where created_at > now() - interval '24 hours'),
  'now', now()
) as r
