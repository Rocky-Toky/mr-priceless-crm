-- Mr Priceless CRM - Mr Priceless's own Facebook / Instagram lead-form
-- enquiries land straight in the sales Pipeline (Rocky, 30 Nov 2026: "these
-- guys should just land in the main pipeline"). The Inbound leads page is gone.
-- sync-meta-leads still copies each lead into inbound_leads (sql/116); a
-- trigger here turns every one into a contact + a deal at the new "New lead"
-- stage, marked as from Meta (deals.lead_source = 'meta', shown with the Meta
-- logo). Deals from anywhere else keep lead_source null.
-- Run after 116. Safe to re-run: a lead only ever makes one deal
-- (deals.meta_lead_id / deals.inbound_lead_id).

alter table deals add column if not exists lead_source text;      -- 'meta' = a Meta lead form; null = anything else
alter table deals add column if not exists meta_lead_id text;
alter table deals add column if not exists inbound_lead_id uuid;
alter table deals add column if not exists lead_info jsonb;       -- { form, ad, ad_id, campaign, page_id, came_in, answers: [{q,a}] }
create unique index if not exists deals_meta_lead_id_key on deals (meta_lead_id) where meta_lead_id is not null;
create unique index if not exists deals_inbound_lead_id_key on deals (inbound_lead_id) where inbound_lead_id is not null;
-- A lead whose deal the team deleted never makes another one (Rocky, 30 Nov 2026: "I deleted
-- them and they flew in again" - the one-off backfill below used to re-run on every deploy).
alter table inbound_leads add column if not exists deal_removed_at timestamptz;

create or replace function public.inbound_lead_deal(l inbound_leads)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_contact uuid;
  v_deal uuid;
  v_digits text := right(regexp_replace(coalesce(l.phone, ''), '\D', '', 'g'), 9);
  v_name text := coalesce(nullif(btrim(l.name), ''), nullif(btrim(l.business), ''), 'Facebook lead');
  v_stage text := case l.status when 'booked' then 'qualified'
                    when 'not_a_fit' then 'disqualified' when 'lost' then 'closed_lost' else 'new_lead' end;
  v_at timestamptz := coalesce(l.created_at, now());
begin
  select id into v_deal from deals
   where inbound_lead_id = l.id or (l.meta_lead_id is not null and meta_lead_id = l.meta_lead_id) limit 1;
  if v_deal is not null then return v_deal; end if;
  if l.deal_removed_at is not null then return null; end if;

  if length(v_digits) >= 7 then
    select id into v_contact from contacts
     where right(regexp_replace(coalesce(phone, ''), '\D', '', 'g'), 9) = v_digits
     order by created_at limit 1;
  end if;
  if v_contact is null and nullif(btrim(l.email), '') is not null then
    select id into v_contact from contacts where lower(email) = lower(btrim(l.email)) order by created_at limit 1;
  end if;
  if v_contact is null then
    insert into contacts (name, company, email, phone, status, created_by)
    values (v_name, nullif(btrim(l.business), ''), nullif(btrim(l.email), ''), nullif(btrim(l.phone), ''), 'lead', 'Facebook lead form')
    returning id into v_contact;
  end if;

  insert into deals (title, contact_id, contact_name, value, stage, notes, created_at, updated_at, created_by,
                     contract_type, deal_date, source, stage_changed_at, stage_history,
                     lead_source, meta_lead_id, inbound_lead_id, lead_info)
  values (coalesce(nullif(btrim(l.business), ''), v_name), v_contact, v_name, 0, v_stage, coalesce(l.notes, ''),
          v_at, now(), 'Facebook lead form',
          'retainer', (v_at at time zone 'Pacific/Auckland')::date, 'inbound', v_at,
          jsonb_build_array(jsonb_build_object('stage', v_stage, 'at', v_at)),
          case when l.meta_lead_id is not null then 'meta' end, l.meta_lead_id, l.id,
          jsonb_build_object('form', l.form_name, 'ad', l.ad_name, 'ad_id', l.ad_id, 'campaign', l.campaign_name,
                             'page_id', l.page_id, 'came_in', v_at, 'email', l.email, 'phone', l.phone,
                             'answers', coalesce(l.answers, '[]'::jsonb)))
  on conflict do nothing
  returning id into v_deal;
  return v_deal;
end $$;
revoke all on function public.inbound_lead_deal(inbound_leads) from public, anon, authenticated;

create or replace function public.inbound_leads_to_deal()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.inbound_lead_deal(new);
  return new;
exception when others then
  raise notice 'inbound_leads_to_deal: %', sqlerrm;
  return new;
end $$;
drop trigger if exists inbound_leads_to_deal on inbound_leads;
create trigger inbound_leads_to_deal after insert on inbound_leads
  for each row execute function public.inbound_leads_to_deal();

-- Deleting a lead's deal marks the lead, so nothing makes its deal again.
create or replace function public.deals_forget_inbound()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.inbound_lead_id is not null or old.meta_lead_id is not null then
    update inbound_leads set deal_removed_at = coalesce(deal_removed_at, now())
     where id = old.inbound_lead_id or (old.meta_lead_id is not null and meta_lead_id = old.meta_lead_id);
  end if;
  return old;
exception when others then
  raise notice 'deals_forget_inbound: %', sqlerrm;
  return old;
end $$;
drop trigger if exists deals_forget_inbound on deals;
create trigger deals_forget_inbound after delete on deals
  for each row execute function public.deals_forget_inbound();

-- Every lead already in (Rocky asked for them in the pipeline): once only, ever.
do $$
declare l inbound_leads;
begin
  if exists (select 1 from crm_migrations where key = '135_backfill_once') then return; end if;
  if not exists (select 1 from deals where inbound_lead_id is not null) then
    for l in select * from inbound_leads i
              where not exists (select 1 from deals d where d.inbound_lead_id = i.id
                                 or (i.meta_lead_id is not null and d.meta_lead_id = i.meta_lead_id))
              order by created_at loop
      perform public.inbound_lead_deal(l);
    end loop;
  end if;
  insert into crm_migrations (key) values ('135_backfill_once') on conflict do nothing;
end $$;

-- Undo the re-adds, once: deals the old backfill put back after the team had deleted them.
-- They were all made by a deploy's run of this file on 30 Nov 2026 after the first one (03:09
-- UTC), never moved or edited since; a lead's own deal from the live trigger is made in the
-- same moment as the lead, so it's never caught here.
do $$
declare n int := 0;
begin
  if exists (select 1 from crm_migrations where key = '135_undo_readds') then return; end if;
  with gone as (
    delete from deals d
     using inbound_leads i
     where d.inbound_lead_id = i.id
       and d.created_by = 'Facebook lead form'
       and jsonb_array_length(coalesce(d.stage_history, '[]'::jsonb)) <= 1
       and d.updated_at is distinct from i.created_at
       and exists (select 1 from unnest(array[
             '2026-11-30 03:20:04+00', '2026-11-30 11:04:01+00', '2026-11-30 11:14:59+00', '2026-11-30 11:19:56+00',
             '2026-11-30 11:30:08+00', '2026-11-30 11:33:55+00', '2026-11-30 12:09:37+00', '2026-11-30 12:14:48+00']::timestamptz[]) r(at)
                    where d.updated_at between r.at - interval '12 seconds' and r.at + interval '2 seconds')
    returning d.id)
  select count(*) into n from gone;
  insert into crm_migrations (key) values ('135_undo_readds') on conflict do nothing;
  raise notice 'deals put back by mistake and removed again: %', n;
end $$;

-- The Contacted stage was dropped (Rocky, 30 Nov 2026): anything there goes back to New lead.
update deals set stage = 'new_lead', updated_at = now() where stage = 'contacted';

select (select count(*) from inbound_leads) as inbound_leads,
       (select count(*) from deals where inbound_lead_id is not null) as deals_from_leads,
       (select count(*) from deals where lead_source = 'meta') as meta_deals,
       (select count(*) from deals where stage = 'new_lead') as new_lead_stage,
       (select count(*) from inbound_leads where deal_removed_at is not null) as leads_deleted_from_pipeline;
