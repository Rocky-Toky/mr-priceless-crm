-- Mr Priceless CRM - Territory splits Auckland into its areas (3 Dec 2026: Auckland is too big for one
-- row - split it by South, East, West and North Shore). territory_city() (keep in step with trCity in
-- js/app.js) now keeps North Shore, East / South / West Auckland and Central Auckland (Auckland CBD) as
-- their own rows (Manukau -> South, Waitakere -> West); businesses saved as just "Auckland" show as
-- "Auckland (area not set)". dial_territory() picks this up because it calls territory_city().
-- Nothing in the data changes. Safe to re-run. Run after 159.

create or replace function public.territory_city(r text)
returns text
language sql immutable
as $$
  select case lower(btrim(coalesce(r, '')))
    when '' then ''
    when 'auckland' then 'Auckland (area not set)'
    when 'auckland cbd' then 'Central Auckland'
    when 'central auckland' then 'Central Auckland'
    when 'east auckland' then 'East Auckland'
    when 'north shore' then 'North Shore'
    when 'south auckland' then 'South Auckland'
    when 'manukau' then 'South Auckland'
    when 'west auckland' then 'West Auckland'
    when 'waitakere' then 'West Auckland'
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

select count(distinct public.territory_city(region)) as cities,
       count(*) filter (where public.territory_city(region) = 'Auckland (area not set)') as auckland_area_not_set_dials,
       count(*) filter (where public.territory_city(region) in ('North Shore', 'East Auckland', 'South Auckland', 'West Auckland', 'Central Auckland')) as auckland_area_dials
  from dial_log;
