-- Mr Priceless CRM - every outbound dial, so the Territory page can show which regions and industries
-- have been called, how long ago, and whether it's the 1st, 2nd or 3rd time through (Rocky, 3 Dec 2026:
-- "a super super clean system and structure to know which areas and industries have been hit and how
-- long ago ... give it 6 months before saying we can hit again but just make it clear it is the 2nd or
-- 3rd time calling through that industry").
-- dial_log: one row per dial from the Dialler (the app writes it in logDialOutcome), with the region /
-- industry the business had when it was rung. Team only; not in the realtime publication (the page
-- loads it on open).
-- Backfill, once (crm_migrations key 153_dial_log_backfill): every "[3 Dec 2026, 7:05 pm - max] No Answer"
-- line already in dial_prospects.notes becomes a dial (en-NZ and en-US date styles; "Changed to ..." and
-- "(didn't call)" lines are not dials). On every deploy: a business with calls but no dial near its
-- last_called_at gets one row for that last call, so "last called" is never missing.
-- dial_territory(): per region + industry, each time through ("round": calling that picks up again after
-- a break of 60+ days starts a new one) with when it started / ended, dials, businesses rung, meetings
-- booked and who rang last. Prints counts only. Run after 152. Safe to re-run.

create table if not exists dial_log (
  id uuid primary key default gen_random_uuid(),
  prospect_id uuid references dial_prospects(id) on delete set null,
  region text,
  industry text,
  outcome text,
  called_by text,
  called_at timestamptz not null default now(),
  source text not null default 'app'      -- app | notes (backfill) | last_call (filled from last_called_at)
);
create index if not exists dial_log_combo on dial_log (region, industry, called_at);
create index if not exists dial_log_prospect on dial_log (prospect_id, called_at);
create unique index if not exists dial_log_once on dial_log (prospect_id, called_at);

do $$
declare p record;
begin
  alter table public.dial_log enable row level security;
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'dial_log' loop
    execute format('drop policy %I on public.dial_log', p.policyname);
  end loop;
  create policy "team only" on public.dial_log for all using (public.is_allowlisted()) with check (public.is_allowlisted());
end $$;

-- Backfill from the call notes, once.
do $$
declare n_nz int := 0; n_us int := 0;
begin
  if exists (select 1 from crm_migrations where key = '153_dial_log_backfill') then
    raise notice 'dial log backfill: already done';
    return;
  end if;
  with src as (
    select p.id, p.region, p.industry, p.last_called_by,
           regexp_replace(coalesce(p.notes, ''), '[  ]', ' ', 'g') as notes
      from dial_prospects p
     where coalesce(p.notes, '') like '%[%'
  ), nz as (   -- [3 Dec 2026, 7:05 pm - max] No Answer: ...
    select s.id, s.region, s.industry, s.last_called_by,
           m[1]::int as d, lower(left(m[2], 3)) as mon, m[3]::int as y, m[4]::int as h, m[5]::int as mi, lower(m[6]) as ap,
           btrim(m[7]) as who, btrim(m[8]) as label
      from src s, regexp_matches(s.notes, '\[(\d{1,2}) ([A-Za-z]{3,4})\.? (\d{4})(?:,| at) (\d{1,2}):(\d{2}) ?([ap])\.?m\.? - ([^\]]+)\] ([^\n]*)', 'gi') m
  ), us as (   -- [Dec 3, 2026, 7:05 PM - max] No Answer: ...
    select s.id, s.region, s.industry, s.last_called_by,
           m[2]::int as d, lower(left(m[1], 3)) as mon, m[3]::int as y, m[4]::int as h, m[5]::int as mi, lower(m[6]) as ap,
           btrim(m[7]) as who, btrim(m[8]) as label
      from src s, regexp_matches(s.notes, '\[([A-Za-z]{3,4})\.? (\d{1,2}), (\d{4}),?(?: at)? (\d{1,2}):(\d{2}) ?([ap])\.?m\.? - ([^\]]+)\] ([^\n]*)', 'gi') m
  ), allm as (
    select *, 'nz' as kind from nz union all select *, 'us' from us
  ), parsed as (
    select a.*,
           (position(a.mon in 'janfebmaraprmayjunjulaugsepoctnovdec') + 2) / 3 as mo,
           case
             when a.label ~* '^changed to' or a.label ~* 'didn.t call' then null
             when a.label ~* '^no answer' then 'no_answer'
             when a.label ~* '^decision maker unavailable' then 'dm_unavailable'
             when a.label ~* '^call back' then 'call_back'
             when a.label ~* '^not interested' then 'not_interested'
             when a.label ~* '^disqualified' then 'disqualified'
             when a.label ~* '^booked meeting' then 'booked_meeting'
           end as outcome
      from allm a
  ), ins as (
    insert into dial_log (prospect_id, region, industry, outcome, called_by, called_at, source)
    select x.id, nullif(btrim(x.region), ''), nullif(btrim(x.industry), ''), x.outcome,
           case when split_part(coalesce(x.last_called_by, ''), '@', 1) = x.who then x.last_called_by else x.who end,
           make_timestamp(x.y, x.mo, x.d, (x.h % 12) + case when x.ap = 'p' then 12 else 0 end, x.mi, 0) at time zone 'Pacific/Auckland',
           'notes'
      from parsed x
     where x.outcome is not null and x.mo between 1 and 12 and x.d between 1 and 31 and x.y between 2020 and 2100
       and x.h between 1 and 12 and x.mi between 0 and 59
    on conflict (prospect_id, called_at) do nothing
    returning 1
  )
  select count(*) into n_nz from ins;
  insert into crm_migrations (key) values ('153_dial_log_backfill');
  raise notice 'dial log backfill: % dials read from call notes', n_nz;
end $$;

-- Every deploy: a business with calls but nothing logged near its last call gets that last call.
do $$
declare n int := 0;
begin
  with ins as (
    insert into dial_log (prospect_id, region, industry, outcome, called_by, called_at, source)
    select p.id, nullif(btrim(p.region), ''), nullif(btrim(p.industry), ''), p.last_outcome, p.last_called_by, p.last_called_at, 'last_call'
      from dial_prospects p
     where coalesce(p.calls_made, 0) > 0 and p.last_called_at is not null
       and not exists (select 1 from dial_log l where l.prospect_id = p.id
                        and l.called_at between p.last_called_at - interval '3 minutes' and p.last_called_at + interval '3 minutes')
    on conflict (prospect_id, called_at) do nothing
    returning 1
  )
  select count(*) into n from ins;
  raise notice 'dial log: % last calls filled in', n;
end $$;

-- Each time through a region + industry. A new round starts when calling picks up again after 60+ days.
create or replace function public.dial_territory()
returns table (region text, industry text, round int, started timestamptz, ended timestamptz,
               dials int, businesses int, meetings int, last_by text)
language sql stable
set search_path = public
as $$
  with d as (
    select coalesce(nullif(btrim(l.region), ''), '') as region, coalesce(nullif(btrim(l.industry), ''), '') as industry,
           l.prospect_id, l.outcome, l.called_by, l.called_at
      from dial_log l
  ), g as (
    select d.*, lag(d.called_at) over (partition by d.region, d.industry order by d.called_at) as prev from d
  ), r as (
    select g.*, sum(case when g.prev is null or g.called_at - g.prev > interval '60 days' then 1 else 0 end)
                  over (partition by g.region, g.industry order by g.called_at rows unbounded preceding) as rnd
      from g
  )
  select r.region, r.industry, r.rnd::int, min(r.called_at), max(r.called_at), count(*)::int,
         count(distinct r.prospect_id)::int, count(*) filter (where r.outcome = 'booked_meeting')::int,
         (array_agg(r.called_by order by r.called_at desc))[1]
    from r
   group by r.region, r.industry, r.rnd
   order by r.region, r.industry, r.rnd
$$;
revoke all on function public.dial_territory() from public;
grant execute on function public.dial_territory() to authenticated;

do $$
begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;

select count(*) as dials_logged,
       count(*) filter (where source = 'notes') as from_notes,
       count(*) filter (where source = 'last_call') as from_last_call,
       count(*) filter (where source = 'app') as from_app,
       count(distinct (coalesce(region, '') || '|' || coalesce(industry, ''))) as region_industry_combos
  from dial_log;
