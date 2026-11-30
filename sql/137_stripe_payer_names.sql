-- Mr Priceless CRM - name a Stripe payer once and the CRM remembers it
-- (Rocky, 30 Nov 2026: "set the name of the payment person on the CRM and once
-- I do that any future payments you'll remember are from him").
-- stripe_payer_names maps anything that identifies a payer - their Stripe
-- customer (cus_...), "email:<address>" or "card:<fingerprint>" (the same card
-- always has the same fingerprint) - to the name Rocky gave them and,
-- optionally, the client they are. stripe_payments.card_fp is filled by
-- sync-stripe. Run after 118 and 136. Safe to re-run.
alter table stripe_payments add column if not exists card_fp text;

create table if not exists stripe_payer_names (
  key text primary key,
  name text not null,
  client_id uuid references clients(id) on delete set null,
  updated_at timestamptz not null default now(),
  updated_by text
);

do $$
declare p record;
begin
  alter table public.stripe_payer_names enable row level security;
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'stripe_payer_names' loop
    execute format('drop policy %I on public.stripe_payer_names', p.policyname);
  end loop;
  create policy "team only" on public.stripe_payer_names for all using (public.is_allowlisted()) with check (public.is_allowlisted());
end $$;

-- Once: the next sync re-reads 180 days so older payments get their card fingerprint.
do $$
begin
  if exists (select 1 from crm_migrations where key = '137_stripe_card_fp') then return; end if;
  update stripe_sync_status set cursor_at = null where id = 1;
  insert into crm_migrations (key) values ('137_stripe_card_fp');
end $$;

select (select count(*) from stripe_payer_names) as named_payers,
       (select count(*) from stripe_payments where card_fp is not null) as payments_with_card;
