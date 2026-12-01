-- Mr Priceless CRM - every deal at the Onboarding stage gets its client card (Rocky, 2 Dec 2026: "why
-- did you decide not to put Uttam in?"). Client cards used to be made at Pending Results; since 2 Dec
-- they're made when a deal reaches Onboarding, but only when it's moved there - deals that were
-- already sitting at Onboarding never got one, so they couldn't show on the Onboarding page.
-- Once only (crm_migrations key 147_onboarding_cards), for deals at Onboarding with no card linked to
-- them and no card under the same business name. Prints counts only. Safe to re-run.
do $$
declare n int := 0;
begin
  if exists (select 1 from crm_migrations where key = '147_onboarding_cards') then
    raise notice 'onboarding cards: already done';
    return;
  end if;
  with src as (
    select d.id, d.assignee,
           btrim(coalesce(nullif(btrim(ct.company), ''),
                          nullif(btrim(split_part(coalesce(d.contact_name, ''), ' - ', 2)), ''),
                          nullif(btrim(split_part(d.title, ' - ', 1)), ''),
                          d.contact_name, d.title)) as biz
      from deals d
      left join contacts ct on ct.id = d.contact_id
     where d.stage = 'onboarding'
       and not exists (select 1 from clients c where c.source_deal_id = d.id)
  ), todo as (
    select * from src s
     where coalesce(s.biz, '') <> ''
       and not exists (select 1 from clients c where lower(btrim(c.name)) = lower(s.biz))
  ), ins as (
    insert into clients (name, stage, stage_changed_at, source_deal_id, onboarding_progress, notes)
    select t.biz, 'onboarding', now(), t.id,
           jsonb_build_object('signed_at', now()) || case when t.assignee in ('rocky', 'max') then jsonb_build_object('owner', t.assignee) else '{}'::jsonb end,
           'Made from its deal at the Onboarding stage.'
      from todo t
    returning 1
  )
  select count(*) into n from ins;
  insert into crm_migrations (key) values ('147_onboarding_cards') on conflict do nothing;
  raise notice 'onboarding cards: % made', n;
end $$;

select (select count(*) from deals d where d.stage = 'onboarding') as deals_at_onboarding,
       (select count(*) from deals d where d.stage = 'onboarding'
          and not exists (select 1 from clients c where c.source_deal_id = d.id)) as without_a_linked_card;
