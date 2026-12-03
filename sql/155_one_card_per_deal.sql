-- Mr Priceless CRM - one client card per deal (Rocky, 3 Dec 2026: "Diagnose why there were 2 horsepower
-- added remove 1 and make sure it doesnt happen again").
-- 1. Prints (counts / seconds only) how the HorsePower cards were made: same deal or not, how far apart,
--    and what made each (the browser's "Auto-created ..." note, or sql/147's "Made from its deal ...").
-- 2. Once (key 155_horsepower_dupe): keeps the HorsePower card with the most in it (app logins, leads,
--    website form key, then the oldest) and deletes the others, but only cards with no leads and no app
--    logins of their own.
-- 3. Every deploy: a unique index so two client cards can never point at the same deal (only made once
--    no duplicates are left; otherwise it prints how many deals still have two cards).
-- Safe to re-run.

-- 1. What happened.
select count(*) as horsepower_cards,
       count(distinct source_deal_id) as different_deals,
       count(*) filter (where source_deal_id is null) as cards_without_deal,
       round(extract(epoch from max(created_at) - min(created_at))) as seconds_between_first_and_last,
       count(*) filter (where notes like 'Auto-created%') as made_by_moving_the_deal,
       count(*) filter (where notes like 'Made from its deal%') as made_by_sql_147
  from clients where name ilike '%horse%power%';

-- 2. Remove the extra card(s), once.
do $$
declare keep uuid; n int := 0; skipped int := 0; r record;
begin
  if exists (select 1 from crm_migrations where key = '155_horsepower_dupe') then
    raise notice 'horsepower duplicate: already done';
    return;
  end if;
  if (select count(*) from clients where name ilike '%horse%power%') < 2 then
    raise notice 'horsepower duplicate: nothing to remove';
    insert into crm_migrations (key) values ('155_horsepower_dupe') on conflict do nothing;
    return;
  end if;
  select c.id into keep
    from clients c
   where c.name ilike '%horse%power%'
   order by (select count(*) from client_portal_users u where u.client_id = c.id) desc,
            (select count(*) from client_leads l where l.client_id = c.id) desc,
            (c.web_form_key is not null) desc,
            c.created_at asc
   limit 1;
  for r in select c.id from clients c where c.name ilike '%horse%power%' and c.id <> keep loop
    if exists (select 1 from client_portal_users u where u.client_id = r.id)
       or exists (select 1 from client_leads l where l.client_id = r.id) then
      skipped := skipped + 1;
    else
      delete from clients where id = r.id;
      n := n + 1;
    end if;
  end loop;
  insert into crm_migrations (key) values ('155_horsepower_dupe') on conflict do nothing;
  raise notice 'horsepower duplicate: % removed, % kept because they have leads or app logins', n, skipped;
end $$;

-- 3. Never two cards for one deal.
do $$
declare dupes int;
begin
  select count(*) into dupes from (
    select source_deal_id from clients where source_deal_id is not null group by source_deal_id having count(*) > 1
  ) x;
  if dupes = 0 then
    create unique index if not exists clients_one_per_deal on clients (source_deal_id) where source_deal_id is not null;
    raise notice 'one card per deal: locked in';
  else
    raise notice 'one card per deal: % deals still have more than one card, lock not added yet', dupes;
  end if;
end $$;
