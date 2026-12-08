-- Mr Priceless CRM - Uttam is Paint Projects Pro (Rocky, 8 Dec 2026: "Uttam is meant to be painting projects
-- pro"). Two cards were the same business: "Uttam" (made from his Onboarding deal by sql/147, with the
-- onboarding checklist and the deal link) and "Paint Projects Pro Ltd" (made by sql/164 for their landing
-- page's quote form, with the form key and any website leads, no deal). This keeps the Uttam card, moves
-- everything the other card has onto it (leads, app logins, the form key, anything else with its client_id;
-- where both cards already had a row that can only exist once, Uttam's is kept), deletes the extra card,
-- and names the card - and the deal's title, if it still says Uttam - "Paint Projects Pro".
-- Once only (crm_migrations key 167_uttam_paint_projects), and only when there's exactly one card called
-- Uttam and exactly one Paint Projects card that isn't linked to a deal. Prints counts only. Safe to re-run.
do $$
declare
  n_a int; n_b int; a uuid; b uuid; bkey text; bplat text[]; bnotes text; t record; r record; n int; moved int := 0; dropped int := 0; dl uuid;
begin
  if exists (select 1 from crm_migrations where key = '167_uttam_paint_projects') then
    raise notice 'uttam / paint projects pro: already done';
    return;
  end if;
  select count(*) into n_a from clients where btrim(name) ilike 'uttam';
  select count(*) into n_b from clients where name ilike '%paint%project%' and source_deal_id is null;
  if n_a <> 1 or n_b <> 1 then
    raise notice 'uttam / paint projects pro: % Uttam cards and % unlinked Paint Projects cards - nothing changed', n_a, n_b;
    return;
  end if;
  select id, source_deal_id into a, dl from clients where btrim(name) ilike 'uttam';
  select id, web_form_key, ad_platforms, notes into b, bkey, bplat, bnotes from clients where name ilike '%paint%project%' and source_deal_id is null;
  if a = b then return; end if;

  -- Everything pointing at the extra card: foreign keys to clients, plus any uuid column called client_id.
  for t in
    select distinct c.relname as tbl, a2.attname as col
      from pg_constraint k
      join pg_class c on c.oid = k.conrelid
      join pg_namespace ns on ns.oid = c.relnamespace and ns.nspname = 'public'
      join pg_attribute a2 on a2.attrelid = k.conrelid and a2.attnum = k.conkey[1]
     where k.contype = 'f' and k.confrelid = 'public.clients'::regclass and array_length(k.conkey, 1) = 1
    union
    select c.table_name, c.column_name
      from information_schema.columns c
      join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
     where c.table_schema = 'public' and c.column_name = 'client_id' and c.data_type = 'uuid' and c.table_name <> 'clients'
  loop
    begin
      execute format('update public.%I set %I = $1 where %I = $2', t.tbl, t.col, t.col) using a, b;
      get diagnostics n = row_count; moved := moved + n;
    exception when unique_violation then
      -- Some row can only exist once per client and both cards had it: move them one by one, and where
      -- Uttam's card already has that row, his stays and the extra card's copy goes.
      for r in execute format('select ctid from public.%I where %I = $1', t.tbl, t.col) using b loop
        begin
          execute format('update public.%I set %I = $1 where ctid = $2', t.tbl, t.col) using a, r.ctid;
          moved := moved + 1;
        exception when unique_violation then
          execute format('delete from public.%I where ctid = $1', t.tbl) using r.ctid;
          dropped := dropped + 1;
        end;
      end loop;
    end;
  end loop;

  update clients set web_form_key = null where id = b;
  delete from clients where id = b;
  update clients
     set name = 'Paint Projects Pro',
         web_form_key = coalesce(web_form_key, bkey),
         ad_platforms = case when coalesce(array_length(ad_platforms, 1), 0) = 0 then bplat else ad_platforms end,
         notes = case when coalesce(btrim(notes), '') = '' then bnotes else notes end,
         updated_at = now()
   where id = a;
  update deals set title = 'Paint Projects Pro' || substr(title, length(split_part(title, ' - ', 1)) + 1), updated_at = now()
   where id = dl and btrim(split_part(title, ' - ', 1)) ilike 'uttam';
  get diagnostics n = row_count;
  raise notice 'uttam / paint projects pro: merged - % rows moved, % duplicate rows dropped, deal renamed: %', moved, dropped, n;
  insert into crm_migrations (key) values ('167_uttam_paint_projects') on conflict do nothing;
end $$;

select (select count(*) from crm_migrations where key = '167_uttam_paint_projects') as merged,
       (select count(*) from clients where btrim(name) ilike 'uttam') as uttam_cards,
       (select count(*) from clients where name ilike '%paint%project%') as paint_projects_cards,
       (select count(*) from clients where web_form_key = 'paint-projects-pro') as with_form_key,
       (select count(*) from client_leads l join clients c on c.id = l.client_id where c.name ilike '%paint%project%') as their_leads,
       (select count(*) from client_portal_users u join clients c on c.id = u.client_id where c.name ilike '%paint%project%') as their_app_logins;
