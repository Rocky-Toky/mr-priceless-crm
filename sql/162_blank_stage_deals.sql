-- Mr Priceless CRM - put back deals saved with a blank stage (6 Dec 2026: a New lead renamed and given a
-- value in the Edit deal form disappeared from the Pipeline). The form's stage list had no "New lead", so
-- saving a New lead deal stored an empty stage and it showed in no column. The form is fixed in the app;
-- this moves any deal whose stage is blank back to New lead. Only touches deals with no stage at all.
-- Prints counts only. Safe to re-run.

with fixed as (
  update deals
     set stage = 'new_lead', updated_at = now()
   where stage is null or btrim(stage) = ''
  returning 1
)
select (select count(*) from fixed) as deals_put_back_to_new_lead,
       (select count(*) from deals where stage = 'new_lead') as deals_at_new_lead;
