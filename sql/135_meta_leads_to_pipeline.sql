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

-- Every lead already in (Rocky asked for them in the pipeline), once each.
do $$
declare l inbound_leads;
begin
  for l in select * from inbound_leads i
            where not exists (select 1 from deals d where d.inbound_lead_id = i.id
                               or (i.meta_lead_id is not null and d.meta_lead_id = i.meta_lead_id))
            order by created_at loop
    perform public.inbound_lead_deal(l);
  end loop;
end $$;

-- The Contacted stage was dropped (Rocky, 30 Nov 2026): anything there goes back to New lead.
update deals set stage = 'new_lead', updated_at = now() where stage = 'contacted';

select (select count(*) from inbound_leads) as inbound_leads,
       (select count(*) from deals where inbound_lead_id is not null) as deals_from_leads,
       (select count(*) from deals where lead_source = 'meta') as meta_deals,
       (select count(*) from deals where stage = 'new_lead') as new_lead_stage;
