-- Mr Priceless CRM - take the old Facebook leads the 8 Dec catch-up added back out of the clients' apps,
-- and make sure no lead is missed from now on (Rocky, 8 Dec 2026: "All those leads ... from before the ones
-- we established were missing can you remove these please since they're old - I just don't want our clients
-- to see this - just ensure no leads get lost from now on").
--
-- 1. Once only (crm_migrations key 166_meta_catchup_cleanup): a catch-up lead is one that came straight from
--    Meta (source meta) and was already more than 3 days old when it was added - the normal sync only ever
--    reads the last 3 days, so only the catch-up could add those. Leads the client already did something
--    with (a stage pick, note, call or Call tap) are kept. Their phone alerts / activity go with them.
-- 2. client_meta_page_sync: when each client's Facebook Page was last read OK. The sync (sync-meta-leads)
--    now reads every lead since then, so a Page that stops working for a while catches up when it's back,
--    but never reaches back before the Page was first connected.
-- Prints counts only. Safe to re-run.

create table if not exists client_meta_page_sync (
  client_id uuid not null references clients(id) on delete cascade,
  page_id text not null,
  first_ok_at timestamptz not null default now(),
  last_ok_at timestamptz not null default now(),
  primary key (client_id, page_id)
);
alter table client_meta_page_sync enable row level security;
drop policy if exists "team can see" on client_meta_page_sync;
create policy "team can see" on client_meta_page_sync for select using (public.is_allowlisted());

with old as (
  select id,
         (coalesce(jsonb_array_length(client_log), 0) > 0 or coalesce(jsonb_array_length(call_log), 0) > 0
          or client_dialled_at is not null or coalesce(client_stage, 'new') <> 'new') as touched
    from client_leads
   where source = 'meta' and external_lead_id like 'meta:%'
     and lead_created_at is not null and lead_created_at < created_at - interval '3 days'
     and not exists (select 1 from crm_migrations where key = '166_meta_catchup_cleanup')
), gone as (
  delete from client_leads where id in (select id from old where not touched) returning 1
), mark as (
  insert into crm_migrations (key)
  select '166_meta_catchup_cleanup' where not exists (select 1 from crm_migrations where key = '166_meta_catchup_cleanup')
  returning 1
)
select (select count(*) from mark) as first_run,
       (select count(*) from old) as old_catchup_leads,
       (select count(*) from gone) as removed,
       (select count(*) from old where touched) as kept_client_worked_on,
       (select count(*) from client_meta_page_sync) as pages_tracked;
