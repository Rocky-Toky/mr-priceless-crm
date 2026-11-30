-- Mr Priceless CRM - margin on Priceless trade jobs + live Google Ads spend
-- (Rocky, 30 Nov 2026). Run after 122 and 132. Safe to re-run.
--
-- Margin: each lead can have its own margin % (plastering_leads.margin_pct);
-- otherwise the business's usual margin (trade_businesses.default_margin_pct).
-- Profit this month on the board = won jobs x margin - Google ad spend.
--
-- Ad spend: a Google Ads script (copied from the board's Settings, pasted into
-- Google Ads -> Tools -> Scripts, run hourly) sends each day's spend to
-- submit_trade_ad_spend with the business's own key (trade_businesses.ads_key,
-- readable by the team only). No Google developer token needed.
alter table plastering_leads add column if not exists margin_pct numeric;
-- Stages are now New / Contacted / Quoted / Accepted (status 'won', which a
-- signed estimate already sets) / Paid ('paid') / Lost. Money only counts once
-- a job is Paid; paid_at is when it moved there (set by the board).
alter table plastering_leads add column if not exists paid_at timestamptz;
alter table trade_businesses add column if not exists default_margin_pct numeric;
alter table trade_businesses add column if not exists ads_key uuid default gen_random_uuid();
update trade_businesses set ads_key = gen_random_uuid() where ads_key is null;

create table if not exists trade_ad_spend (
  business text not null,
  day date not null,
  cost numeric not null default 0,
  clicks integer,
  impressions integer,
  conversions numeric,
  currency text,
  updated_at timestamptz not null default now(),
  primary key (business, day)
);

do $$
declare p record;
begin
  alter table public.trade_ad_spend enable row level security;
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'trade_ad_spend' loop
    execute format('drop policy %I on public.trade_ad_spend', p.policyname);
  end loop;
  create policy "team only" on public.trade_ad_spend for all using (public.is_allowlisted()) with check (public.is_allowlisted());
end $$;

-- Called by the Google Ads script (anon key). The key picks the business; only
-- the last 400 days are accepted, at most 400 rows a call.
create or replace function public.submit_trade_ad_spend(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key uuid;
  v_business text;
  v_row jsonb;
  v_day date;
  v_n int := 0;
begin
  begin v_key := (p->>'key')::uuid; exception when others then v_key := null; end;
  if v_key is null then return jsonb_build_object('ok', false, 'error', 'missing key'); end if;
  select key into v_business from trade_businesses where ads_key = v_key;
  if v_business is null then return jsonb_build_object('ok', false, 'error', 'unknown key'); end if;
  if jsonb_typeof(p->'days') <> 'array' then return jsonb_build_object('ok', false, 'error', 'no days'); end if;
  for v_row in select * from jsonb_array_elements(p->'days') limit 400 loop
    begin v_day := (v_row->>'day')::date; exception when others then continue; end;
    if v_day is null or v_day < current_date - 400 or v_day > current_date + 1 then continue; end if;
    insert into trade_ad_spend (business, day, cost, clicks, impressions, conversions, currency, updated_at)
    values (v_business, v_day,
      greatest(0, coalesce((v_row->>'cost')::numeric, 0)),
      nullif(v_row->>'clicks', '')::int, nullif(v_row->>'impressions', '')::int,
      nullif(v_row->>'conversions', '')::numeric, nullif(left(coalesce(p->>'currency', ''), 8), ''), now())
    on conflict (business, day) do update set
      cost = excluded.cost, clicks = excluded.clicks, impressions = excluded.impressions,
      conversions = excluded.conversions, currency = coalesce(excluded.currency, trade_ad_spend.currency), updated_at = now()
    where (trade_ad_spend.cost, trade_ad_spend.clicks, trade_ad_spend.impressions, trade_ad_spend.conversions)
      is distinct from (excluded.cost, excluded.clicks, excluded.impressions, excluded.conversions);
    v_n := v_n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'business', v_business, 'days', v_n);
end $$;
revoke all on function public.submit_trade_ad_spend(jsonb) from public;
grant execute on function public.submit_trade_ad_spend(jsonb) to anon, authenticated;

select (select count(*) from trade_businesses where ads_key is not null) as businesses_with_key,
       (select count(*) from trade_ad_spend) as spend_days,
       (select count(*) from plastering_leads where margin_pct is not null) as leads_with_margin;
