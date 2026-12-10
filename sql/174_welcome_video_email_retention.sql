-- Mr Priceless CRM - the "Pre-onboarding · Welcome video" email gets what helps keep a new client
-- (Rocky, 10 Dec 2026: "Add anything into the email that will be benifical from a retention perspective
-- like stoked to have you onboard ect - also you say mate twice right away"): what happens next, the one
-- thing that wins them more work, an honest first few weeks, and how often they'll hear from us. Same
-- text as js/builtin-email-templates.js. Once (crm_migrations key 174_welcome_video_retention), and only
-- while the saved email still has the first version's wording (sql/173), so an edit made in the app is
-- never overwritten. Prints counts only. Safe to re-run.
do $$
declare n int := 0;
begin
  if exists (select 1 from crm_migrations where key = '174_welcome_video_retention') then
    raise notice 'welcome video email (retention): already done';
    return;
  end if;
  update email_templates
     set body = $body$Hey X,

Stoked to have you on board - we're really looking forward to getting more of the right jobs coming your way.

Before our kickoff call, have a quick watch of this short video. It runs through how everything works from here:
https://youtu.be/QT97BCLd6dU

What happens next:
1. Kickoff call - we go through the jobs you want more of, your area and your numbers, and set up your leads app on your phone.
2. We build and launch your ads.
3. New leads land straight in your app and text your phone.

The biggest thing you can do to win more work is call new leads fast, and tap what happened with each one in the app. That's also how we keep sharpening your ads.

The first few weeks are about testing what works best in your area, and it gets better from there. We'll check in with you every week for your first month, and you'll get a report every fortnight showing exactly how it's going.

Any questions at all, just give me a call - always happy to chat.

Cheers,
[Your name]$body$,
         updated_at = now()
   where title = 'Pre-onboarding · Welcome video'
     and replace(body, E'\r', '') = $old$Hey X,

Stoked to have you on board mate.

Before our kickoff call, have a quick watch of this short video. It runs through how everything works from here:
https://youtu.be/QT97BCLd6dU

Any questions, just give me a call.

Cheers,
[Your name]$old$;
  get diagnostics n = row_count;
  insert into crm_migrations (key) values ('174_welcome_video_retention');
  raise notice 'welcome video email (retention): % updated', n;
end $$;
