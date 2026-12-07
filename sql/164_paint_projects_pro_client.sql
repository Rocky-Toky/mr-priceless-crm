-- Mr Priceless CRM - Paint Projects Pro gets its client card (Rocky, 7 Dec 2026: "whenever i ask you to do
-- conversion tracking you should automatically make sure leads are also pushed to their client portal").
-- Paint Projects Pro (house painter, Auckland; Google Ads 717-826-2499) had no client in the CRM, so
-- quote requests from paint-projects-pro.netlify.app (web_form_key 'paint-projects-pro', sql/158) had
-- nowhere to land. This makes the one card, with the key, so submit_client_lead (sql/124) puts them in
-- their leads and their app.
-- Linked to a deal named like "Paint Projects" if there is one (stage Live when that deal is at Pending
-- Results / Closed Won, else Onboarding); otherwise made at Onboarding.
-- Safe to re-run: does nothing once any client is named like "Paint Projects". Prints counts only.
do $$
declare d record; st text := 'onboarding';
begin
  if exists (select 1 from clients where name ilike '%paint%project%') then
    update clients set web_form_key = 'paint-projects-pro'
     where id = (select id from clients where name ilike '%paint%project%' limit 1)
       and (select count(*) from clients where name ilike '%paint%project%') = 1
       and web_form_key is null
       and not exists (select 1 from clients where web_form_key = 'paint-projects-pro');
    raise notice 'paint projects pro: card already there';
    return;
  end if;
  select dl.id, dl.stage, dl.assignee into d
    from deals dl left join contacts ct on ct.id = dl.contact_id
   where (dl.title ilike '%paint%project%' or dl.contact_name ilike '%paint%project%' or ct.company ilike '%paint%project%')
     and not exists (select 1 from clients c where c.source_deal_id = dl.id)
   order by dl.updated_at desc nulls last limit 1;
  if d.id is not null and d.stage in ('pending_results', 'closed_won') then st := 'live'; end if;
  insert into clients (name, stage, stage_changed_at, source_deal_id, onboarding_progress, notes, web_form_key, ad_platforms)
  values ('Paint Projects Pro Ltd', st, now(), d.id,
          jsonb_build_object('signed_at', now()) || case when d.assignee in ('rocky', 'max') then jsonb_build_object('owner', d.assignee) else '{}'::jsonb end,
          'House painter, Auckland. Landing page paint-projects-pro.netlify.app (quote form key paint-projects-pro). Google Ads 717-826-2499.',
          case when exists (select 1 from clients where web_form_key = 'paint-projects-pro') then null else 'paint-projects-pro' end,
          array['google']);
  raise notice 'paint projects pro: card made (linked deal: %, stage: %)', (d.id is not null), st;
end $$;

select (select count(*) from clients where name ilike '%paint%project%') as paint_projects_cards,
       (select count(*) from clients where web_form_key = 'paint-projects-pro') as with_form_key,
       (select stage from clients where web_form_key = 'paint-projects-pro' limit 1) as stage,
       (select source_deal_id is not null from clients where web_form_key = 'paint-projects-pro' limit 1) as linked_to_deal;
