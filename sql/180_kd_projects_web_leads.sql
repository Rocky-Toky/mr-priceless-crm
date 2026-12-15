-- Mr Priceless CRM - KD Projects website quote form (Rocky, 15 Dec 2026).
-- KD Projects (landscaping, Auckland) gets the web_form_key 'kd-projects' so quote requests from
-- their website (kd-projects.netlify.app) land in their leads and their app through
-- submit_client_lead (sql/124).
-- If a client named like "KD Projects" / "KD Landscape" is already there, it just gets the key
-- (only when exactly one matches, it has no key, and no other client uses it).
-- If there's no card yet, it makes one (like sql/164): linked to a deal named like KD Projects if
-- there is one (stage Live when that deal is at Pending Results / Closed Won, else Onboarding),
-- otherwise at Onboarding, so the page's enquiries always have somewhere to land.
-- Safe to re-run: does nothing more once a card exists. Prints counts only.
do $$
declare d record; st text := 'onboarding';
begin
  if exists (select 1 from clients where name ilike '%kd project%' or name ilike '%kd landscap%' or name ilike 'kd %') then
    update clients set web_form_key = 'kd-projects'
     where id = (select id from clients where name ilike '%kd project%' or name ilike '%kd landscap%' or name ilike 'kd %' limit 1)
       and (select count(*) from clients where name ilike '%kd project%' or name ilike '%kd landscap%' or name ilike 'kd %') = 1
       and web_form_key is null
       and not exists (select 1 from clients where web_form_key = 'kd-projects');
    raise notice 'kd projects: card already there';
    return;
  end if;
  select dl.id, dl.stage, dl.assignee into d
    from deals dl left join contacts ct on ct.id = dl.contact_id
   where (dl.title ilike '%kd project%' or dl.contact_name ilike '%kd project%' or ct.company ilike '%kd project%')
     and not exists (select 1 from clients c where c.source_deal_id = dl.id)
   order by dl.updated_at desc nulls last limit 1;
  if d.id is not null and d.stage in ('pending_results', 'closed_won') then st := 'live'; end if;
  insert into clients (name, stage, stage_changed_at, source_deal_id, onboarding_progress, notes, web_form_key, ad_platforms)
  values ('KD Projects', st, now(), d.id,
          jsonb_build_object('signed_at', now()) || case when d.assignee in ('rocky', 'max') then jsonb_build_object('owner', d.assignee) else '{}'::jsonb end,
          'Landscaping, Auckland. Website kd-projects.netlify.app (quote form key kd-projects).',
          case when exists (select 1 from clients where web_form_key = 'kd-projects') then null else 'kd-projects' end,
          array['google']);
  raise notice 'kd projects: card made (linked deal: %, stage: %)', (d.id is not null), st;
end $$;

select (select count(*) from clients where name ilike '%kd project%' or name ilike '%kd landscap%' or name ilike 'kd %') as kd_cards,
       (select count(*) from clients where web_form_key = 'kd-projects') as with_form_key,
       (select stage from clients where web_form_key = 'kd-projects' limit 1) as stage,
       (select source_deal_id is not null from clients where web_form_key = 'kd-projects' limit 1) as linked_to_deal;
