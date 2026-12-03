-- Mr Priceless CRM - Horse Power Solar web form key, narrower match (Rocky, 3 Dec 2026).
-- sql/150 found two clients named like "Horse Power", so it set nothing.
-- This picks the one real HorsePower Solar card: not a test client, not churned,
-- named like "Horse Power" AND "Solar" (else, if still more than one, the one
-- made from a deal). Sets 'horsepower-solar' only when exactly one fits, no
-- client has the key yet, and that card has no key. Safe to re-run.

with c as (
  select id, source_deal_id from clients
  where name ilike '%horse%power%' and not coalesce(is_test, false) and coalesce(stage, '') <> 'churned'
), s as (
  select c.* from c join clients k on k.id = c.id where k.name ilike '%solar%'
), pick as (
  select id from s where (select count(*) from s) = 1
  union all
  select id from s where (select count(*) from s) > 1 and source_deal_id is not null
    and (select count(*) from s where source_deal_id is not null) = 1
  union all
  select id from c where (select count(*) from s) = 0 and (select count(*) from c) = 1
)
update clients set web_form_key = 'horsepower-solar'
where id = (select id from pick limit 1)
  and (select count(*) from pick) = 1
  and web_form_key is null
  and not exists (select 1 from clients where web_form_key = 'horsepower-solar');

-- Counts only (the repo is public): matches by trait, and whether the key is set.
select (select count(*) from clients where name ilike '%horse%power%') as matches,
       (select count(*) from clients where name ilike '%horse%power%' and coalesce(is_test, false)) as test_cards,
       (select count(*) from clients where name ilike '%horse%power%' and stage = 'churned') as churned,
       (select count(*) from clients where name ilike '%horse%power%' and name ilike '%solar%') as named_solar,
       (select count(*) from clients where name ilike '%horse%power%' and source_deal_id is not null) as from_deal,
       (select count(*) from clients where web_form_key = 'horsepower-solar') as key_set;
