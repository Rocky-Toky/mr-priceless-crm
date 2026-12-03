-- Mr Priceless CRM - put RCL Contracting's deal back at the Onboarding stage (Rocky, 3 Dec 2026: "RCL
-- Contracting's deal disappeared but he still has an app login and hes still in the onboarding stage can
-- you add him back as a deal in the onboarding stage").
-- Once only (crm_migrations key 154_rcl_deal), and only when exactly one client card matches. If a deal
-- for them still exists (linked to the card, or under the same name) it's moved back to Onboarding;
-- otherwise a new Onboarding deal is made (value from their billing fee / Stripe billing amount, owner from
-- the card, contact matched by company). Either way the card is linked to it. Prints counts only.
-- Safe to re-run.
do $$
declare
  n_cards int; cl record; d record; ct record; did uuid; fee numeric; what text;
begin
  if exists (select 1 from crm_migrations where key = '154_rcl_deal') then
    raise notice 'rcl deal: already done';
    return;
  end if;
  select count(*) into n_cards from clients where name ilike 'rcl contracting%';
  if n_cards <> 1 then
    raise notice 'rcl deal: % matching client cards, nothing changed', n_cards;
    return;
  end if;
  select * into cl from clients where name ilike 'rcl contracting%';

  -- A deal that's still there: the one the card points at, else the newest under the same name.
  select * into d from deals where id = cl.source_deal_id;
  if not found then
    select * into d from deals
     where title ilike '%rcl contracting%' or contact_name ilike '%rcl contracting%'
     order by coalesce(stage_changed_at, created_at) desc limit 1;
  end if;

  if found then
    did := d.id;
    if d.stage = 'onboarding' then
      what := 'already at Onboarding, linked';
    else
      what := 'moved from ' || d.stage || ' to Onboarding';
      update deals
         set stage = 'onboarding', stage_changed_at = now(), updated_at = now(),
             stage_history = coalesce(stage_history, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('stage', 'onboarding', 'at', now()))
       where id = did;
    end if;
  else
    select * into ct from contacts where company ilike 'rcl contracting%' or name ilike '%rcl contracting%'
     order by created_at desc limit 1;
    fee := nullif(cl.onboarding_progress -> 'billing' ->> 'fee', '')::numeric;
    if fee is null and to_regclass('public.stripe_billing') is not null then
      execute 'select amount from stripe_billing where client_id = $1' into fee using cl.id;
    end if;
    insert into deals (title, contact_id, contact_name, value, stage, contract_type, assignee, deal_date,
                       stage_changed_at, stage_history, notes, created_by)
    values (cl.name, ct.id, coalesce(ct.name, cl.name), coalesce(fee, 0), 'onboarding', 'retainer',
            nullif(cl.onboarding_progress ->> 'owner', ''), current_date, now(),
            jsonb_build_array(jsonb_build_object('stage', 'onboarding', 'at', now())),
            'Put back at Onboarding - the old deal had gone missing.', 'claude')
    returning id into did;
    what := 'new deal made at Onboarding' || case when ct.id is null then '' else ' (contact linked)' end
            || case when coalesce(fee, 0) > 0 then ' with their monthly fee' else ' with no value yet' end;
  end if;

  update clients set source_deal_id = did, updated_at = now() where id = cl.id;
  insert into crm_migrations (key) values ('154_rcl_deal') on conflict do nothing;
  raise notice 'rcl deal: %', what;
end $$;

select (select count(*) from deals where stage = 'onboarding') as deals_at_onboarding;
