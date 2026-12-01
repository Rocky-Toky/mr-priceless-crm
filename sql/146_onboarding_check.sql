-- Mr Priceless CRM - why are some clients on Onboarding? (Rocky, 2 Dec 2026). Read-only: prints
-- counts only (no names) of client cards marked Onboarding by how they're linked to a deal and that
-- deal's stage, so the logs show what put them there. The CRM now keeps any client whose deal is still
-- being sold (before the Onboarding deal stage) off both Onboarding and Clients. Safe to re-run.
select coalesce(d.stage, n.stage, 'no deal found') as deal_stage,
       case when c.source_deal_id is not null then 'linked' when n.stage is not null then 'same name' else 'none' end as how,
       count(*) as onboarding_cards
  from clients c
  left join deals d on d.id = c.source_deal_id
  left join lateral (
    select d2.stage from deals d2
     where c.source_deal_id is null
       and length(c.name) >= 4
       and lower(d2.title) like lower(split_part(c.name, ' ', 1)) || ' ' || lower(split_part(c.name, ' ', 2)) || '%'
     order by d2.updated_at desc nulls last limit 1
  ) n on true
 where c.stage = 'onboarding' and not coalesce(c.is_test, false)
 group by 1, 2 order by 3 desc;
