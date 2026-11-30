-- Mr Priceless CRM - Google Ads accounts link themselves to their clients
-- (Rocky, 30 Nov 2026: "These need to be setup for all the google ads accounts -
-- except for the ones named other ... Add them all into the CRM properly").
--
-- Every time the Google Ads script sends accounts (submit_google_ads, sql/138),
-- google_link_accounts() looks at each account the team hasn't set by hand:
--   * a manager account, or one named "Other" / "Others" -> hidden
--   * otherwise linked to the one client whose name clearly matches it
--     (same name, or the client's distinctive words all in the account's name,
--     or the other way round). Two possible clients, or none -> left for the
--     team to pick on Ads -> Google. Test and archived clients are skipped.
-- Picking a client or hiding / showing an account on the page sets set_by_hand,
-- and the CRM never changes that account again.
-- Safe to re-run.

alter table google_accounts add column if not exists is_manager boolean not null default false;
alter table google_accounts add column if not exists set_by_hand boolean not null default false;

-- Words in a business name, lower case, without "Ltd", "NZ" and the like.
create or replace function public.gl_name_words(s text)
returns text[]
language sql immutable
as $$
  select coalesce(array_agg(distinct w), '{}')
  from regexp_split_to_table(lower(regexp_replace(coalesce(s, ''), '&', ' and ', 'g')), '[^a-z0-9]+') as w
  where w <> '' and w not in ('ltd', 'limited', 'the', 'and', 'nz', 'au', 'co', 'company', 'group', 'pty', 'inc',
    'google', 'ads', 'adwords', 'account', 'new', 'zealand', 'australia', 'of')
$$;

-- The words that tell one tradie apart from another (no trade words).
create or replace function public.gl_name_key(s text)
returns text[]
language sql immutable
as $$
  select coalesce(array_agg(w), '{}') from unnest(public.gl_name_words(s)) as w
  where w not in ('plastering', 'plasterer', 'plasterers', 'plaster', 'painting', 'painters', 'painter', 'paint',
    'build', 'builds', 'builder', 'builders', 'building', 'construction', 'constructions', 'concrete', 'roofing', 'roofers',
    'plumbing', 'plumber', 'plumbers', 'electrical', 'electrician', 'electricians', 'electric', 'landscaping', 'landscapes',
    'landscape', 'fencing', 'decking', 'tiling', 'tiler', 'tilers', 'cleaning', 'cleaners', 'renovations', 'renovation',
    'joinery', 'carpentry', 'drainage', 'gib', 'stopping', 'services', 'service', 'solutions', 'trades', 'trade',
    'projects', 'homes', 'home', 'property', 'maintenance', 'repairs', 'contracting', 'contractors', 'civil', 'interiors')
$$;

create or replace function public.google_link_accounts()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  a record; v_ids uuid[]; n_hidden int := 0; n_linked int := 0; n_left int := 0;
begin
  for a in select customer_id, name, is_manager from google_accounts
           where not set_by_hand and client_id is null and not hidden loop
    if a.is_manager or coalesce(a.name, '') ~* '\mothers?\M' then
      update google_accounts set hidden = true where customer_id = a.customer_id;
      n_hidden := n_hidden + 1;
      continue;
    end if;
    -- Mr Priceless's own account is never guessed (it would look like Priceless Plastering).
    if coalesce(a.name, '') = '' or a.name ~* 'mr\s*priceless' then n_left := n_left + 1; continue; end if;
    with s as (
      select c.id,
        case
          when cardinality(gl_name_words(c.name)) > 0
             and gl_name_words(c.name) <@ gl_name_words(a.name) and gl_name_words(a.name) <@ gl_name_words(c.name) then 3
          when cardinality(gl_name_key(c.name)) > 0 and gl_name_key(c.name) <@ gl_name_words(a.name) then 2
          when cardinality(gl_name_key(a.name)) > 0 and gl_name_key(a.name) <@ gl_name_words(c.name) then 2
          else 0 end as score
      from clients c
      where not coalesce(c.is_test, false) and coalesce(c.stage, '') <> 'archived'
    )
    select array_agg(id) into v_ids
    from (select id, score, max(score) over () as best from s) z
    where score > 0 and score = best;
    if coalesce(cardinality(v_ids), 0) = 1 then
      update google_accounts set client_id = v_ids[1] where customer_id = a.customer_id;
      n_linked := n_linked + 1;
    else
      n_left := n_left + 1;
    end if;
  end loop;
  return jsonb_build_object('hidden', n_hidden, 'linked', n_linked, 'left_to_pick', n_left);
end $$;
revoke all on function public.google_link_accounts() from public, anon;
-- Only submit_google_ads (as owner) calls it.

-- Sort out any accounts already in the CRM. Counts only (the deploy log is public).
select public.google_link_accounts() as google_link_accounts,
       (select count(*) from google_accounts) as google_accounts,
       (select count(*) from google_accounts where client_id is not null) as linked,
       (select count(*) from google_accounts where hidden) as hidden;
