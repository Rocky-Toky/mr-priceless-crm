-- Mr Priceless CRM - Territory groups places into North Island cities (3 Dec 2026: Auckland and East
-- Auckland, Taranaki and New Plymouth showed as different places; show every North Island city over
-- 10,000 people instead).
-- territory_city(region): the city a Dialler region counts as on the Territory page (keep in step with
-- trCity in js/app.js): Auckland's parts -> Auckland, Waikato -> Hamilton, Taranaki -> New Plymouth,
-- Bay of Plenty -> Tauranga, Hawkes Bay -> Napier, Manawatu-Whanganui -> Palmerston North, Northland /
-- Paihia / Kerikeri -> Whangarei, Paraparaumu / Waikanae -> Kapiti Coast, Orewa / Whangaparaoa ->
-- Hibiscus Coast; anything else keeps its own name. dial_territory() now groups by that city, so the
-- Auckland suburbs' calls count as one Auckland. The Dialler and dial_log keep the region as it was.
-- Nothing is changed in the data. Safe to re-run.

create or replace function public.territory_city(r text)
returns text
language sql immutable
as $$
  select case lower(btrim(coalesce(r, '')))
    when '' then ''
    when 'auckland cbd' then 'Auckland'
    when 'east auckland' then 'Auckland'
    when 'north shore' then 'Auckland'
    when 'south auckland' then 'Auckland'
    when 'west auckland' then 'Auckland'
    when 'central auckland' then 'Auckland'
    when 'manukau' then 'Auckland'
    when 'waitakere' then 'Auckland'
    when 'waikato' then 'Hamilton'
    when 'taranaki' then 'New Plymouth'
    when 'bay of plenty' then 'Tauranga'
    when 'mount maunganui' then 'Tauranga'
    when 'hawkes bay' then 'Napier'
    when 'hawke''s bay' then 'Napier'
    when 'manawatu-whanganui' then 'Palmerston North'
    when 'manawatu' then 'Palmerston North'
    when 'northland' then 'Whangarei'
    when 'paihia' then 'Whangarei'
    when 'kerikeri' then 'Whangarei'
    when 'whangārei' then 'Whangarei'
    when 'paraparaumu' then 'Kapiti Coast'
    when 'waikanae' then 'Kapiti Coast'
    when 'kāpiti coast' then 'Kapiti Coast'
    when 'orewa' then 'Hibiscus Coast'
    when 'whangaparaoa' then 'Hibiscus Coast'
    when 'taupō' then 'Taupo'
    when 'whakatāne' then 'Whakatane'
    when 'hāwera' then 'Hawera'
    when 'wellington region' then 'Wellington'
    else btrim(r)
  end
$$;
grant execute on function public.territory_city(text) to authenticated;

create or replace function public.dial_territory()
returns table (region text, industry text, round int, started timestamptz, ended timestamptz,
               dials int, businesses int, meetings int, last_by text)
language sql stable
set search_path = public
as $$
  with d as (
    select public.territory_city(l.region) as region, coalesce(nullif(btrim(l.industry), ''), '') as industry,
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

select count(distinct coalesce(region, '')) as regions_before,
       count(distinct public.territory_city(region)) as cities_after,
       count(distinct (public.territory_city(region) || '|' || coalesce(industry, ''))) as city_industry_combos
  from dial_log;
