-- Mr Priceless CRM - RCL Contracting's card back to the Onboarding stage (Rocky, 3 Dec 2026: "he's still in
-- the onboarding stage"). sql/156 showed his card at Live while his deal is at Onboarding. Once (key
-- 157_rcl_card), only when exactly one card matches and it isn't already Onboarding. Counts only. Safe to re-run.
do $$
declare n int := 0;
begin
  if exists (select 1 from crm_migrations where key = '157_rcl_card') then return; end if;
  if (select count(*) from clients where name ilike 'rcl contracting%') = 1 then
    update clients set stage = 'onboarding', stage_changed_at = now(), updated_at = now()
     where name ilike 'rcl contracting%' and coalesce(stage, '') <> 'onboarding';
    get diagnostics n = row_count;
  end if;
  insert into crm_migrations (key) values ('157_rcl_card') on conflict do nothing;
  raise notice 'rcl card: % moved to onboarding', n;
end $$;
select (select string_agg(coalesce(stage, '-'), ',') from clients where name ilike 'rcl contracting%') as rcl_card_stage;
