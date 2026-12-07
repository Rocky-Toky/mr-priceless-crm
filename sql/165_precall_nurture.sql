-- Mr Priceless CRM - pre-call nurture sent by the CRM (Max, 8 Dec 2026: "build the sales call
-- nurture sequences ... every nurture email or message being visible and editable in the crm").
-- precall_nurture_steps: one row per text / email (wording, timing, on/off), edited on
-- Sales -> Meetings -> Messages. The starting messages are added by the CRM the first time that
-- tab opens (PM_NURTURE_DEFAULTS in js/app.js), so this file holds no wording.
-- precall_nurture_sends: every message sent (or tried) to a meeting, once per step per meeting
-- time - a reschedule starts them again.
-- precall_settings.nurture_on: the master switch (off until the team turns it on). While it's on,
-- the precall-meetings function sends these every 5 minutes and stops tagging prospects in GHL,
-- so GHL's own "Pre-call - nurture" workflow doesn't send as well. Safe to re-run.

create table if not exists precall_nurture_steps (
  key text primary key,
  sort integer not null default 0,
  channel text not null default 'sms' check (channel in ('sms', 'email')),
  name text not null default '',
  timing text not null default 'booked'
    check (timing in ('booked', 'after_booking_day', 'before_meeting_day', 'before_meeting_min', 'noshow', 'onehour_noanswer')),
  days integer not null default 0,
  at_time text not null default '09:00',
  minutes integer not null default 0,
  min_before integer not null default 30,
  only_if text not null default 'any' check (only_if in ('any', 'confirmed', 'unconfirmed')),
  subject text,
  body text not null default '',
  enabled boolean not null default true,
  updated_by text,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table if not exists precall_nurture_sends (
  id uuid primary key default gen_random_uuid(),
  meeting_id uuid not null references meetings(id) on delete cascade,
  step_key text not null,
  starts_at timestamptz not null,               -- the meeting time it was for
  channel text not null,
  to_addr text,
  subject text,
  body text,
  status text not null default 'sending',       -- sending | sent | failed | skipped
  error text,
  via text,                                     -- tnz | email
  due_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  unique (meeting_id, step_key, starts_at)
);
create index if not exists precall_nurture_sends_recent on precall_nurture_sends (created_at desc);

alter table precall_settings add column if not exists nurture_on boolean not null default false;
alter table precall_settings add column if not exists nurture_seeded boolean not null default false;

do $$
declare t text; p record;
begin
  foreach t in array array['precall_nurture_steps', 'precall_nurture_sends'] loop
    execute format('alter table public.%I enable row level security', t);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    execute format('create policy "team only" on public.%I for all using (public.is_allowlisted()) with check (public.is_allowlisted())', t);
  end loop;
  raise notice 'precall nurture: % messages saved, % sent so far, switched %',
    (select count(*) from precall_nurture_steps), (select count(*) from precall_nurture_sends where status = 'sent'),
    (select case when nurture_on then 'on' else 'off' end from precall_settings where id = 1);
end $$;
