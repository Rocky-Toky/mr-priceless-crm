-- Mr Priceless CRM - Commission for Dialler only logins (Rocky, 9 Dec 2026: "make a Money tab for Thor so that
-- he can see who he is getting paid for so EJM should be on there aswell as any others that sign where he has a
-- comission owed" ... "just call it Commission").
-- dialler_users.person = which team member a Dialler only login is (the deals.assignee key): Thor's logins are
-- 'thor'. my_commission() gives that person the deals they're paid commission on - signed (the deal is at
-- Onboarding, Pending Results or Closed Won) and theirs on the deal - with only what the Commission page shows:
-- the business, the contact's name, the deal and client stage, when it signed, when its ads went live and the
-- monthly commission set on the deal. Never the deal's value, notes or anything else, and none of the open
-- pipeline. A Dialler only login only ever gets their own; the team (full access) can pass a person.
-- Prints counts only. Safe to re-run.

alter table public.dialler_users add column if not exists person text;
update public.dialler_users set person = 'thor'
where person is null and lower(email) in ('thor@mrpriceless.com', 'thrkamhadi810@gmail.com');

create or replace function public.my_commission(p_person text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, auth
as $$
declare who text;
begin
  if p_person is not null and public.is_allowlisted() then
    who := p_person;
  else
    select d.person into who
    from auth.users u
    join public.dialler_users d on lower(d.email) = lower(u.email)
    where u.id = auth.uid() and u.email_confirmed_at is not null
    limit 1;
  end if;
  if coalesce(who, '') = '' then
    return jsonb_build_object('person', null, 'deals', '[]'::jsonb);
  end if;
  return jsonb_build_object('person', who, 'deals', coalesce((
    select jsonb_agg(x.row order by x.name)
    from (
      select coalesce(nullif(trim(c.name), ''), nullif(trim(split_part(d.title, ' - ', 1)), ''), d.title) as name,
             jsonb_build_object(
               'id', d.id,
               'name', coalesce(nullif(trim(c.name), ''), nullif(trim(split_part(d.title, ' - ', 1)), ''), d.title),
               'contact', nullif(trim(coalesce(d.contact_name, '')), ''),
               'stage', d.stage,
               'client_stage', c.stage,
               'signed_at', coalesce((
                  select min((h ->> 'at')::timestamptz)
                  from jsonb_array_elements(case when jsonb_typeof(d.stage_history) = 'array' then d.stage_history else '[]'::jsonb end) h
                  where h ->> 'stage' in ('onboarding', 'pending_results', 'closed_won')
                    and coalesce(h ->> 'at', '') ~ '^\d{4}-\d{2}-\d{2}'
               ), d.stage_changed_at, d.created_at),
               'ads_live', coalesce(c.ad_start_date, d.commission_invoice_date),
               'monthly', d.commission_initial_amount
             ) as row
      from public.deals d
      left join lateral (
        select cl.name, cl.stage, cl.ad_start_date
        from public.clients cl
        where cl.source_deal_id = d.id
        order by cl.created_at
        limit 1
      ) c on true
      where d.assignee = who and d.stage in ('onboarding', 'pending_results', 'closed_won')
    ) x
  ), '[]'::jsonb));
end $$;
revoke all on function public.my_commission(text) from public;
grant execute on function public.my_commission(text) to authenticated;

select (select count(*) from public.dialler_users where person is not null) as dialler_logins_with_a_person,
       (select count(*) from public.deals d
         where d.assignee in (select person from public.dialler_users where person is not null)
           and d.stage in ('onboarding', 'pending_results', 'closed_won')) as deals_on_their_commission;
