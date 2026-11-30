-- Mr Priceless CRM - margin on Priceless trade jobs as a dollar amount
-- (Rocky, 30 Nov 2026: "don't put percentage margin, just put the number").
-- Profit this month on the board = margin of paid jobs - Google ad spend.
-- (margin_pct / default_margin_pct from sql/133 are no longer used.) Safe to re-run.
alter table plastering_leads add column if not exists margin numeric;
select count(*) filter (where margin is not null) as leads_with_margin from plastering_leads;
