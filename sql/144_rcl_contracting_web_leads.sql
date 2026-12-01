-- Mr Priceless CRM - RCL Contracting landing page quote form (Rocky, 1 Dec 2026).
-- Gives RCL Contracting (Hastings, Hawke's Bay; company Landscape Construction
-- Limited, trading as RCL Contracting) the web_form_key 'rcl-contracting' so
-- their landing page (rcl-contracting.netlify.app) posts enquiries into their
-- leads through submit_client_lead (sql/124). Run after 124.
-- Safe to re-run: only sets the key when exactly one client is named like
-- "RCL Contracting" or "Landscape Construction", it has no key yet, and no
-- other client uses it. Re-runs on every CRM deploy, so it sets the key as
-- soon as that client is added.

update clients set web_form_key = 'rcl-contracting'
where id = (select id from clients
             where name ilike 'rcl%' or name ilike '%rcl contracting%' or name ilike 'landscape construction%'
             limit 1)
  and (select count(*) from clients
        where name ilike 'rcl%' or name ilike '%rcl contracting%' or name ilike 'landscape construction%') = 1
  and web_form_key is null
  and not exists (select 1 from clients where web_form_key = 'rcl-contracting');

-- How many clients matched (a count only, no names), and the clients with a key.
select (select count(*) from clients
         where name ilike 'rcl%' or name ilike '%rcl contracting%' or name ilike 'landscape construction%') as rcl_matches,
       (select json_agg(json_build_object('name', name, 'key', web_form_key)) from clients where web_form_key is not null) as keyed;
