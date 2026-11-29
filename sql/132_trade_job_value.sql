-- Mr Priceless CRM - job value on Priceless trade leads (Rocky, 29 Nov 2026).
-- What the job's worth (or was won for), set from the lead's side panel on the
-- Priceless leads board; each column adds them up. Run after 114. Safe to re-run.
alter table plastering_leads add column if not exists job_value numeric;
select count(*) filter (where job_value is not null) as leads_with_value from plastering_leads;
