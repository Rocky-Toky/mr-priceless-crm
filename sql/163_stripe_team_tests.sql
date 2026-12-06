-- Mr Priceless CRM - our own team's Stripe tests (6 Dec 2026: Max's test payment showed as an overdue
-- payer on Money). Anything billed to a @mrpriceless.com email is a test. The app now leaves those out of
-- every Stripe list, total and Today row (stDropTests). This switches off Monthly invoices for any client
-- billed to our own email and cancels their invoices / reminders still waiting, so nothing gets sent.
-- Invoices already in Stripe are left as they are. Prints counts only. Safe to re-run.

do $$
declare n_bill int := 0; n_inv int := 0; n_rem int := 0;
begin
  if to_regclass('public.stripe_billing') is null then
    raise notice 'stripe team tests: billing tables not there yet';
    return;
  end if;
  with b as (
    update stripe_billing set on_stripe = false, updated_at = now(), updated_by = 'Team test - switched off'
     where on_stripe and email ilike '%@mrpriceless.com'
    returning 1
  ) select count(*) into n_bill from b;
  with i as (
    update stripe_invoices_out set status = 'skipped', updated_at = now()
     where status in ('waiting', 'approved') and email ilike '%@mrpriceless.com'
    returning 1
  ) select count(*) into n_inv from i;
  with r as (
    update stripe_invoice_reminders r set status = 'skipped', decided_by = 'Team test'
      from stripe_invoices_out o
     where o.id = r.invoice_id and r.status = 'waiting' and o.email ilike '%@mrpriceless.com'
    returning 1
  ) select count(*) into n_rem from r;
  raise notice 'stripe team tests: % billing switched off, % invoices and % reminders cancelled', n_bill, n_inv, n_rem;
end $$;

select
  (select count(*) from stripe_customers where email ilike '%@mrpriceless.com') as team_test_customers,
  (select count(*) from stripe_payments where customer_email ilike '%@mrpriceless.com'
      or customer_id in (select id from stripe_customers where email ilike '%@mrpriceless.com')) as team_test_payments,
  (select count(*) from stripe_billing where email ilike '%@mrpriceless.com') as team_billing_rows,
  (select count(*) from stripe_invoices_out where email ilike '%@mrpriceless.com' and status in ('waiting', 'approved')) as team_invoices_still_waiting,
  (select count(*) from stripe_invoices_out where email ilike '%@mrpriceless.com' and status = 'sent') as team_invoices_open_in_stripe;
