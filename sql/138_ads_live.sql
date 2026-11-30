-- Mr Priceless CRM - live Meta and Google Ads numbers for every client
-- (Rocky, 30 Nov 2026: "make 1 for Meta and 1 for Google ... extreme clarity on
-- key things to track like Google keywords ... Meta results CPM CTR ... these
-- should all have a live sync"). Ads → Meta / Google in the CRM read these.
--
-- Meta: the ads-live Edge Function (pg_cron every 30 minutes, header
-- x-cron-secret = app_secrets.ads_live_cron_secret) reads each client's ad
-- account with the Meta system user token: daily account numbers for the last
-- 60 days (meta_daily) and campaign / ad numbers for the last 7 and 30 days
-- (meta_objects).
-- Google: a Google Ads script in Mr Priceless's manager account (or in one
-- client's account) runs hourly and posts every account's numbers to
-- submit_google_ads() with the key in app_secrets.google_ads_sync_key - no
-- Google developer token needed. Accounts are matched to clients in the CRM
-- (google_accounts.client_id).
-- Run after 131. Safe to re-run.

create table if not exists meta_daily (
  client_id uuid not null references clients(id) on delete cascade,
  day date not null,
  spend numeric not null default 0,
  impressions bigint not null default 0,
  reach bigint,
  clicks bigint not null default 0,
  link_clicks bigint not null default 0,
  leads numeric not null default 0,
  synced_at timestamptz not null default now(),
  primary key (client_id, day)
);

create table if not exists meta_objects (
  client_id uuid not null references clients(id) on delete cascade,
  level text not null,                 -- campaign | ad
  object_id text not null,
  period text not null,                -- 7d | 30d
  name text,
  campaign text,
  adset text,
  status text,
  spend numeric not null default 0,
  impressions bigint not null default 0,
  reach bigint,
  frequency numeric,
  clicks bigint not null default 0,
  link_clicks bigint not null default 0,
  leads numeric not null default 0,
  synced_at timestamptz not null default now(),
  primary key (client_id, level, object_id, period)
);

create table if not exists google_accounts (
  customer_id text primary key,        -- 123-456-7890 as digits
  name text,
  currency text,
  client_id uuid references clients(id) on delete set null,
  last_sync_at timestamptz,
  last_error text,
  hidden boolean not null default false
);
-- sql/141: manager accounts are flagged by the script; set_by_hand = the team picked
-- the client / hid it, so the CRM's automatic linking leaves it alone.
alter table google_accounts add column if not exists is_manager boolean not null default false;
alter table google_accounts add column if not exists set_by_hand boolean not null default false;

create table if not exists google_daily (
  customer_id text not null,
  day date not null,
  cost numeric not null default 0,
  clicks bigint not null default 0,
  impressions bigint not null default 0,
  conversions numeric not null default 0,
  conv_value numeric not null default 0,
  synced_at timestamptz not null default now(),
  primary key (customer_id, day)
);

create table if not exists google_objects (
  customer_id text not null,
  kind text not null,                  -- campaign | keyword | term
  object_id text not null,
  period text not null,                -- 7d | 30d
  name text,
  campaign text,
  ad_group text,
  match_type text,
  status text,
  quality_score int,
  budget numeric,
  impression_share numeric,
  cost numeric not null default 0,
  clicks bigint not null default 0,
  impressions bigint not null default 0,
  conversions numeric not null default 0,
  synced_at timestamptz not null default now(),
  primary key (customer_id, kind, object_id, period)
);

create table if not exists ads_live_status (
  id text primary key,                 -- meta | google
  last_ok_at timestamptz,
  last_error text,
  detail jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
insert into ads_live_status (id) values ('meta'), ('google') on conflict (id) do nothing;

do $$
declare t text; p record;
begin
  foreach t in array array['meta_daily', 'meta_objects', 'google_accounts', 'google_daily', 'google_objects', 'ads_live_status'] loop
    execute format('alter table public.%I enable row level security', t);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    execute format('create policy "team only" on public.%I for all using (public.is_allowlisted()) with check (public.is_allowlisted())', t);
  end loop;
end $$;

-- Keys: the cron's and the Google Ads script's (the script's key is shown in the CRM to copy).
insert into app_secrets (name, value)
select 'ads_live_cron_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
where not exists (select 1 from app_secrets where name = 'ads_live_cron_secret');
insert into app_secrets (name, value)
select 'google_ads_sync_key', replace(gen_random_uuid()::text, '-', '')
where not exists (select 1 from app_secrets where name = 'google_ads_sync_key');

-- The team reads the Google script's key to copy it into the script (never anyone else).
create or replace function public.google_ads_sync_key()
returns text language plpgsql security definer set search_path = public as $$
begin
  if not public.is_allowlisted() then raise exception 'Not allowed'; end if;
  return (select value from app_secrets where name = 'google_ads_sync_key');
end $$;
revoke all on function public.google_ads_sync_key() from public, anon;
grant execute on function public.google_ads_sync_key() to authenticated;

-- The Google Ads script posts here (anon key + the sync key). One call can carry
-- several accounts: { key, accounts: [ { customer_id, name, currency, error,
--   daily: [{ day, cost, clicks, impressions, conversions, conv_value }],
--   objects: [{ kind, id, period, name, campaign, ad_group, match_type, status,
--               quality_score, budget, impression_share, cost, clicks, impressions, conversions }] } ] }
-- Each account's 7d / 30d objects are replaced; daily rows are upserted.
create or replace function public.submit_google_ads(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  a jsonb; o jsonb; d jsonb;
  v_cid text; n_acc int := 0; n_obj int := 0; n_day int := 0; v_day date;
begin
  if coalesce(p->>'key', '') = '' or p->>'key' <> (select value from app_secrets where name = 'google_ads_sync_key') then
    return jsonb_build_object('ok', false, 'error', 'unknown key');
  end if;
  if jsonb_typeof(p->'accounts') <> 'array' then return jsonb_build_object('ok', false, 'error', 'no accounts'); end if;
  for a in select * from jsonb_array_elements(p->'accounts') limit 200 loop
    v_cid := regexp_replace(coalesce(a->>'customer_id', ''), '\D', '', 'g');
    if length(v_cid) < 6 then continue; end if;
    n_acc := n_acc + 1;
    insert into google_accounts (customer_id, name, currency, last_sync_at, last_error, is_manager)
    values (v_cid, nullif(left(a->>'name', 200), ''), nullif(left(a->>'currency', 8), ''), now(), nullif(left(a->>'error', 500), ''), coalesce((a->>'manager')::boolean, false))
    on conflict (customer_id) do update set name = coalesce(excluded.name, google_accounts.name), currency = coalesce(excluded.currency, google_accounts.currency),
      last_sync_at = now(), last_error = excluded.last_error, is_manager = excluded.is_manager;
    if jsonb_typeof(a->'daily') = 'array' then
      for d in select * from jsonb_array_elements(a->'daily') limit 400 loop
        begin v_day := (d->>'day')::date; exception when others then continue; end;
        if v_day is null or v_day < current_date - 400 or v_day > current_date + 1 then continue; end if;
        insert into google_daily (customer_id, day, cost, clicks, impressions, conversions, conv_value, synced_at)
        values (v_cid, v_day, greatest(0, coalesce((d->>'cost')::numeric, 0)), coalesce((d->>'clicks')::bigint, 0), coalesce((d->>'impressions')::bigint, 0),
          coalesce((d->>'conversions')::numeric, 0), coalesce((d->>'conv_value')::numeric, 0), now())
        on conflict (customer_id, day) do update set cost = excluded.cost, clicks = excluded.clicks, impressions = excluded.impressions,
          conversions = excluded.conversions, conv_value = excluded.conv_value, synced_at = now();
        n_day := n_day + 1;
      end loop;
    end if;
    if jsonb_typeof(a->'objects') = 'array' then
      delete from google_objects where customer_id = v_cid;
      for o in select * from jsonb_array_elements(a->'objects') limit 6000 loop
        if coalesce(o->>'id', '') = '' or (o->>'kind') not in ('campaign', 'keyword', 'term') or (o->>'period') not in ('7d', '30d') then continue; end if;
        insert into google_objects (customer_id, kind, object_id, period, name, campaign, ad_group, match_type, status, quality_score, budget, impression_share, cost, clicks, impressions, conversions, synced_at)
        values (v_cid, o->>'kind', left(o->>'id', 200), o->>'period', left(o->>'name', 300), left(o->>'campaign', 200), left(o->>'ad_group', 200),
          left(o->>'match_type', 20), left(o->>'status', 30), nullif(o->>'quality_score', '')::int, nullif(o->>'budget', '')::numeric,
          nullif(o->>'impression_share', '')::numeric, greatest(0, coalesce((o->>'cost')::numeric, 0)), coalesce((o->>'clicks')::bigint, 0),
          coalesce((o->>'impressions')::bigint, 0), coalesce((o->>'conversions')::numeric, 0), now())
        on conflict (customer_id, kind, object_id, period) do nothing;
        n_obj := n_obj + 1;
      end loop;
    end if;
  end loop;
  update ads_live_status set last_ok_at = now(), last_error = null, updated_at = now(), detail = jsonb_build_object('accounts', n_acc) where id = 'google';
  -- Link new accounts to their clients, hide manager / "Other" accounts (sql/141).
  if exists (select 1 from pg_proc where proname = 'google_link_accounts') then perform public.google_link_accounts(); end if;
  return jsonb_build_object('ok', true, 'accounts', n_acc, 'days', n_day, 'objects', n_obj);
end $$;
revoke all on function public.submit_google_ads(jsonb) from public;
grant execute on function public.submit_google_ads(jsonb) to anon, authenticated;

-- Meta every 30 minutes (at :07 and :37).
create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;
select cron.unschedule('ads-live-meta') where exists (select 1 from cron.job where jobname = 'ads-live-meta');
select cron.schedule(
  'ads-live-meta',
  '7,37 * * * *',
  $$
  select net.http_post(
    url := 'https://chaexdenosljtdwuyjnw.supabase.co/functions/v1/ads-live',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer sb_publishable_2FnHNV8THv1QUrFumCzu4A_WyCD9UH_',
      'x-cron-secret', (select value from public.app_secrets where name = 'ads_live_cron_secret')
    ),
    body := '{"action":"meta_sync"}'::jsonb,
    timeout_milliseconds := 300000
  );
  $$
);

do $$
begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;

select (select count(*) from clients where coalesce(meta_ad_account_id, '') <> '') as clients_with_meta,
       (select count(*) from meta_daily) as meta_days,
       (select count(*) from google_accounts) as google_accounts;
