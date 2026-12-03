-- Mr Priceless CRM - the pre-onboarding welcome email, rewritten for the new system (Rocky, 3 Dec 2026:
-- "fix the pre onboarding pack ... super clean email ... include the link to pre onboarding video").
-- Leads go to the client's own app, no quote guarantee, the only prep is the video + one full-body
-- photo, signed by Rocky. The app only adds built-in templates when the title is missing, so this
-- updates the saved copy. Once only (crm_migrations key 152_pre_onboarding_email), so later edits in
-- the app are kept. Prints counts only. Safe to re-run.
do $$
declare n int := 0;
begin
  if exists (select 1 from crm_migrations where key = '152_pre_onboarding_email') then
    raise notice 'pre-onboarding email: already done';
    return;
  end if;
  update email_templates
     set subject = 'Welcome to Mr Priceless, X - see you on [onboarding day and time]',
         body = $body$Hey X,

Great to catch up earlier mate - stoked to have you on board. Looking forward to our kickoff call on [onboarding day and time].

Before then, just two quick things:

1. Watch this short video. It walks you through how everything works:
https://youtu.be/QT97BCLd6dU

2. Reply to this email with one full-body photo of yourself (head to toe, ideally in your work gear). A quick phone snap is perfect - we'll use it in your ads.

I've also attached your welcome pack. It's a quick read with everything you need to know.

How it'll go from here:

- Kickoff call: we go through the jobs you want, your area and your numbers, and set up your leads app on your phone
- Technical setup: we get access to your Meta and Google ads, build your ads and send a test lead
- Live: every new lead lands in your app and texts your phone. You call them fast, tap what happened, and we keep sharpening your ads

Any questions, just give me a call.

Cheers,
Rocky$body$,
         kind = 'onboarding_pre',
         updated_at = now()
   where title = 'Pre-onboarding · Welcome and onboarding prep';
  get diagnostics n = row_count;
  insert into crm_migrations (key) values ('152_pre_onboarding_email');
  raise notice 'pre-onboarding email: % updated', n;
end $$;
