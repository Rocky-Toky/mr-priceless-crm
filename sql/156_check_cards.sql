-- Mr Priceless CRM - read-only check after sql/154 and sql/155 (3 Dec 2026): is there one HorsePower card,
-- is the one-card-per-deal lock in, and where is RCL Contracting's card and deal. Counts and stage keys only.
select (select count(*) from clients where name ilike '%horse%power%') as horsepower_cards,
       exists (select 1 from pg_indexes where indexname = 'clients_one_per_deal') as one_card_per_deal_locked,
       (select count(*) from clients where name ilike 'rcl contracting%') as rcl_cards,
       (select string_agg(coalesce(c.stage, '-') || ' / deal ' || coalesce(d.stage, 'none') || ' / held ' || coalesce(c.onboarding_progress ->> 'hold_onboarding', 'no'), '; ')
          from clients c left join deals d on d.id = c.source_deal_id where c.name ilike 'rcl contracting%') as rcl_card_stage_deal_stage;
