-- Mr Priceless CRM - Horse Power Solar & Electrical landing page quote form (Rocky, 3 Dec 2026).
-- Gives Horse Power Solar & Electrical (solar installs, Mangawhai / Northland)
-- the web_form_key 'horsepower-solar' so their landing page
-- (horsepower-solar.netlify.app) posts enquiries into their leads through
-- submit_client_lead (sql/124). Run after 124.
-- Safe to re-run: only sets the key when exactly one client is named like
-- "Horse Power" / "HorsePower", it has no key yet, and no other client uses it.
-- Re-runs on every CRM deploy, so it sets the key as soon as that client is added.

update clients set web_form_key = 'horsepower-solar'
where id = (select id from clients where name ilike '%horse%power%' limit 1)
  and (select count(*) from clients where name ilike '%horse%power%') = 1
  and web_form_key is null
  and not exists (select 1 from clients where web_form_key = 'horsepower-solar');

-- How many clients matched (a count only, no names), and the clients with a key.
select (select count(*) from clients where name ilike '%horse%power%') as horsepower_matches,
       (select json_agg(json_build_object('name', name, 'key', web_form_key)) from clients where web_form_key is not null) as keyed;
