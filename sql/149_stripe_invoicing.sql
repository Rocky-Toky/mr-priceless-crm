-- Mr Priceless CRM - monthly invoices through Stripe (Max, 2 Dec 2026).
-- The CRM drafts each client's monthly invoice a few days before it's due;
-- the team approves it (later: automatic), and the stripe-billing Edge
-- Function makes a real Stripe invoice: charged to their saved card / bank
-- when they have one, else emailed with Stripe's pay link plus a link to save
-- their card / bank so it comes out by itself from then on. Unpaid invoices
-- get reminder emails (approved by the team until reminders are automatic).
-- Needs a Stripe key with Write on Customers, Invoices, Payment Intents and
-- Checkout Sessions (repo secret STRIPE_API_KEY). Safe to re-run.

-- Who's billed this way, how much, and when the next one is due.
create table if not exists stripe_billing (
  client_id uuid primary key,
  on_stripe boolean not null default false,
  amount numeric,                       -- per month, before GST
  add_gst boolean not null default true,
  currency text not null default 'nzd',
  email text,                           -- where the invoice goes
  bill_name text,                       -- the name on the invoice
  next_date date,                       -- the next invoice's due date (then a month at a time)
  stripe_customer_id text,
  save_token text unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  saved_method text,                    -- e.g. "Visa 4242" once they've saved one
  saved_checked_at timestamptz,
  updated_by text,
  updated_at timestamptz not null default now()
);

create table if not exists stripe_billing_settings (
  id int primary key default 1 check (id = 1),
  auto_send boolean not null default false,     -- false = each invoice waits for the team
  auto_remind boolean not null default false,   -- false = each reminder waits for the team
  days_before int not null default 5,           -- drafted this many days before it's due
  gst_number text,
  last_run_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);
insert into stripe_billing_settings (id) values (1) on conflict (id) do nothing;

-- Every invoice the CRM makes (or is about to).
create table if not exists stripe_invoices_out (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null,
  due_date date not null,
  period_label text,
  amount numeric not null,              -- before GST
  gst numeric not null default 0,
  total numeric not null,
  currency text not null default 'nzd',
  email text,
  bill_name text,
  status text not null default 'waiting', -- waiting, approved, sending, sent, paid, failed, skipped, void
  how text,                             -- auto_charge (their saved card / bank) or pay_link
  method text,                          -- the card / bank it came out of
  stripe_invoice_id text,
  stripe_url text,                      -- Stripe's pay page
  stripe_pdf text,
  stripe_status text,
  error text,
  approved_by text,
  approved_at timestamptz,
  sent_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (client_id, due_date)
);
create index if not exists stripe_invoices_out_status_idx on stripe_invoices_out (status, due_date);

-- Reminder emails for unpaid invoices: 3 days before, on the day, 3 and 7 days late.
create table if not exists stripe_invoice_reminders (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null,
  step text not null,                   -- before3, due, late3, late7
  status text not null default 'waiting', -- waiting, sent, skipped
  email_id uuid,
  decided_by text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (invoice_id, step)
);

do $$
declare t text; p record;
begin
  foreach t in array array['stripe_billing', 'stripe_billing_settings', 'stripe_invoices_out', 'stripe_invoice_reminders'] loop
    execute format('alter table public.%I enable row level security', t);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    execute format('create policy "team only" on public.%I for all using (public.is_allowlisted()) with check (public.is_allowlisted())', t);
  end loop;
end $$;

insert into app_secrets (name, value)
values ('stripe_billing_cron_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (name) do nothing;

create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

select cron.unschedule('stripe-billing')
where exists (select 1 from cron.job where jobname = 'stripe-billing');

-- Hourly: draft what's coming up, send what's approved, check payments, queue reminders.
select cron.schedule(
  'stripe-billing',
  '41 * * * *',
  $$
  select net.http_post(
    url := 'https://chaexdenosljtdwuyjnw.supabase.co/functions/v1/stripe-billing',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer sb_publishable_2FnHNV8THv1QUrFumCzu4A_WyCD9UH_',
      'x-cron-secret', (select value from public.app_secrets where name = 'stripe_billing_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

do $$ begin
  if exists (select 1 from pg_proc where proname = 'portal_lock_tables') then perform public.portal_lock_tables(); end if;
end $$;

select (select count(*) from stripe_billing where on_stripe) as clients_on_stripe_invoices,
       (select count(*) from stripe_invoices_out where status = 'waiting') as invoices_waiting;
