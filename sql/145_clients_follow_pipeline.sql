-- Mr Priceless CRM - the pipeline decides who's a client (Rocky, 2 Dec 2026: "pending results or
-- closed won MRR means they are a client - onboarding means they are still getting set up; only
-- exception is Dalton Builders, who should sit as onboarding because he pre-paid").
-- Once only (crm_migrations key 145_clients_follow_pipeline), so later changes made in the CRM stick:
--   * a client whose deal is at Pending Results / Closed Won but still on Onboarding -> Live
--     (or Quote Guarantee when they have a quote target), checklist marked live;
--   * a client whose deal is at the Onboarding deal stage but marked Live / Quote Guarantee / At Risk
--     -> Onboarding;
--   * Dalton Builders is held on Onboarding (onboarding_progress.hold_onboarding) until Move to Live.
-- Prints counts only. Run after 144. Safe to re-run.
do $$
declare n_live int := 0; n_onb int := 0; n_hold int := 0;
begin
  if exists (select 1 from crm_migrations where key = '145_clients_follow_pipeline') then
    raise notice 'clients follow pipeline: already done';
    return;
  end if;

  update clients c
     set onboarding_progress = coalesce(c.onboarding_progress, '{}'::jsonb) || '{"hold_onboarding": true}'::jsonb,
         stage = 'onboarding',
         stage_changed_at = case when c.stage is distinct from 'onboarding' then now() else c.stage_changed_at end,
         updated_at = now()
   where c.name ilike 'dalton%';
  get diagnostics n_hold = row_count;

  update clients c
     set stage = case when coalesce(c.quote_target, 0) > 0 then 'quote_guarantee' else 'live' end,
         stage_changed_at = now(),
         updated_at = now(),
         onboarding_progress = coalesce(c.onboarding_progress, '{}'::jsonb)
           || jsonb_build_object('onb_stage', 'live', 'live_at', coalesce(c.onboarding_progress->>'live_at', now()::text))
    from deals d
   where d.id = c.source_deal_id
     and d.stage in ('pending_results', 'closed_won')
     and coalesce(c.stage, 'onboarding') = 'onboarding'
     and coalesce((c.onboarding_progress->>'hold_onboarding')::boolean, false) = false
     and coalesce(c.is_test, false) = false;
  get diagnostics n_live = row_count;

  update clients c
     set stage = 'onboarding', stage_changed_at = now(), updated_at = now()
    from deals d
   where d.id = c.source_deal_id
     and d.stage = 'onboarding'
     and c.stage in ('live', 'quote_guarantee', 'at_risk')
     and coalesce(c.is_test, false) = false;
  get diagnostics n_onb = row_count;

  insert into crm_migrations (key) values ('145_clients_follow_pipeline') on conflict do nothing;
  raise notice 'clients follow pipeline: % moved to client, % back to onboarding, % held on onboarding', n_live, n_onb, n_hold;
end $$;

select count(*) filter (where stage = 'onboarding') as on_onboarding,
       count(*) filter (where stage in ('live', 'quote_guarantee', 'at_risk')) as clients,
       count(*) filter (where coalesce((onboarding_progress->>'hold_onboarding')::boolean, false)) as held_on_onboarding
  from clients where not coalesce(is_test, false);
