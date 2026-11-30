-- Mr Priceless CRM - Stripe payments made through a payment link often have no
-- Stripe customer, so the CRM showed them as "Stripe customer" (Rocky, 30 Nov
-- 2026). sync-stripe now reads the payer's name and email from the charge.
-- This makes the next sync re-read the last 180 days once, so older payments
-- get their names too. Run after 118. Safe to re-run (it only happens once).
do $$
begin
  if exists (select 1 from crm_migrations where key = '136_stripe_payer_names') then return; end if;
  update stripe_sync_status set cursor_at = null where id = 1;
  insert into crm_migrations (key) values ('136_stripe_payer_names');
end $$;

select (select count(*) from stripe_payments where kind = 'one_off') as one_off_payments,
       (select count(*) from stripe_payments where customer_id is null and customer_name is null and customer_email is null) as payments_without_a_name;
