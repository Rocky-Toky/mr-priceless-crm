-- Mr Priceless CRM - the pre-onboarding email is now just the welcome video (Rocky, 10 Dec 2026:
-- "when they are dragged into the onboarding stage the old pre onboarding stuff is no longer relevant
-- at all it should just be the video and i want you to make a new little email template thats relevant").
-- The new email ships in js/builtin-email-templates.js ("Pre-onboarding · Welcome video"). Once
-- (crm_migrations key 173_welcome_video_email): the saved "Pre-onboarding · Welcome and onboarding prep"
-- email becomes the new one - or, if the app has already added the new one, the old one is removed.
-- Later edits in the app are kept. Prints counts only. Safe to re-run.
do $$
declare n_swap int := 0; n_old int := 0;
begin
  if exists (select 1 from crm_migrations where key = '173_welcome_video_email') then
    raise notice 'welcome video email: already done';
    return;
  end if;
  if not exists (select 1 from email_templates where title = 'Pre-onboarding · Welcome video') then
    update email_templates
       set title = 'Pre-onboarding · Welcome video',
           subject = 'Welcome to Mr Priceless, X',
           body = $body$Hey X,

Stoked to have you on board mate.

Before our kickoff call, have a quick watch of this short video. It runs through how everything works from here:
https://youtu.be/QT97BCLd6dU

Any questions, just give me a call.

Cheers,
[Your name]$body$,
           kind = 'onboarding_pre',
           updated_at = now()
     where id = (select id from email_templates
                  where title = 'Pre-onboarding · Welcome and onboarding prep'
                  order by created_at limit 1);
    get diagnostics n_swap = row_count;
  end if;
  delete from email_templates where title = 'Pre-onboarding · Welcome and onboarding prep';
  get diagnostics n_old = row_count;
  insert into crm_migrations (key) values ('173_welcome_video_email');
  raise notice 'welcome video email: % swapped, % old removed', n_swap, n_old;
end $$;
