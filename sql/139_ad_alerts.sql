-- Mr Priceless CRM - ads whose cost per lead suddenly jumps get flagged straight away
-- (Rocky, 30 Nov 2026: "BB Build's CPL on a certain video has climbed like crazy - this kind of
-- shit needs to be flagged asap"). The ads-live sync (every 30 minutes) compares each live ad's
-- last 3 / 7 days with the rest of its 30 days and keeps one open alert per ad here; Today lists
-- them at the top, the Meta page shows them, and new ones are texted to Rocky's mobile
-- (trade_settings.alert_phone - the same number as Priceless leads texts) 7am-9pm NZ unless
-- trade_settings.ad_alerts_on is switched off.
-- Run after 138. Safe to re-run.

create table if not exists ad_alerts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  client_id uuid not null references clients(id) on delete cascade,
  ad_id text not null,
  ad_name text,
  campaign text,
  kind text not null,                   -- cpl_up | no_leads
  win text not null,                    -- 3d | 7d
  recent_spend numeric,
  recent_leads numeric,
  recent_cpl numeric,
  base_cpl numeric,
  ratio numeric,
  texted_at timestamptz,
  done_at timestamptz,                  -- dealt with by the team, or closed by itself
  done_by text
);
create unique index if not exists ad_alerts_one_open on ad_alerts (client_id, ad_id) where done_at is null;
create index if not exists ad_alerts_recent on ad_alerts (created_at desc);

alter table ad_alerts enable row level security;
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'ad_alerts' loop
    execute format('drop policy %I on public.ad_alerts', p.policyname);
  end loop;
end $$;
create policy "team only" on public.ad_alerts for all using (public.is_allowlisted()) with check (public.is_allowlisted());

alter table trade_settings add column if not exists ad_alerts_on boolean not null default true;

do $$
begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;

select (select count(*) from ad_alerts where done_at is null) as open_ad_alerts,
       (select count(*) from ad_alerts) as ad_alerts_all,
       (select alert_phone is not null from trade_settings where id = 1) as phone_set,
       (select ad_alerts_on from trade_settings where id = 1) as ad_texts_on;
