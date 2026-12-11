import { assertEquals } from "jsr:@std/assert@1";
import { appStageOf, ghlToApp, NOTE, planImport } from "./history.ts";

const NOW = "2026-12-11T00:00:00Z";
const stages = new Map([
  ["s-rep", "Rep to contact"], ["s-stuck", "Stuck"], ["s-new", "New Lead"], ["s-na", "No answer"],
  ["s-visit", "Site visit booked"], ["s-qsent", "Quote sent"], ["s-qto", "Quote to send"], ["s-won", "Job won"],
  ["s-contact", "Contacted"], ["s-nurture", "Long term nurture"], ["s-odd", "Parked"], ["s-dq", "Disqualified"],
]);
const opp = (id: string, stage: string, extra: any = {}) => ({
  id, pipelineStageId: stage, status: "open", createdAt: "2026-11-01T00:00:00Z", lastStageChangeAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z",
  contactId: "c-" + id, contact: { id: "c-" + id, name: "Pat Lee", phone: "+64 21 000 0" + id.padStart(3, "0"), email: "" }, ...extra,
});

Deno.test("GHL stages map to app stages; brand new leads are left alone", () => {
  assertEquals(ghlToApp("Anything", "won"), "won");
  assertEquals(ghlToApp("Stuck", "lost"), "lost");
  assertEquals(ghlToApp("Disqualified", "lost"), "not_qualified");
  assertEquals(ghlToApp("Rep to contact", "open"), null);
  assertEquals(ghlToApp("Stuck", "open"), null);
  assertEquals(ghlToApp("New Lead", "open"), null);
  assertEquals(ghlToApp("No answer", "open"), null);
  assertEquals(ghlToApp("Site visit booked", "open"), "site_visit");
  assertEquals(ghlToApp("Quote sent", "open"), "quote_sent");
  assertEquals(ghlToApp("Quote to send", "open"), "quote_to_send");
  assertEquals(ghlToApp("Contacted", "open"), "call_scheduled");
  assertEquals(ghlToApp("Long term nurture", "open"), "nurture");
  assertEquals(ghlToApp("Parked", "open"), null);
});

Deno.test("the app stage is worked out like portal_lead_stage", () => {
  assertEquals(appStageOf({ follow_status: "new" }), "new");
  assertEquals(appStageOf({ follow_status: "site_visit" }), "site_visit");
  assertEquals(appStageOf({ follow_status: "in_ghl", status: "Quote sent" }), "quote_sent");
  assertEquals(appStageOf({ follow_status: "new", ghl_status: "won" }), "won");
  assertEquals(appStageOf({ follow_status: "new", client_stage: "lost", client_log: [{ at: "x", stage: "lost" }] }), "lost");
  // A copy of our stage with no pick in the log doesn't count as a pick.
  assertEquals(appStageOf({ follow_status: "no_answer", client_stage: "site_visit", client_log: [] }), "no_answer");
});

Deno.test("new GHL leads go in quietly; brand new ones and unreadable stages are skipped", () => {
  const opps = [
    opp("1", "s-rep"), opp("2", "s-stuck"), opp("3", "s-new"), opp("4", "s-na"), opp("5", "s-odd"),
    opp("6", "s-visit"),
    opp("7", "s-qsent", { monetaryValue: 8500 }),
    opp("8", "s-won", { status: "won", monetaryValue: 12000, lastStatusChangeAt: "2026-11-20T00:00:00Z" }),
    opp("9", "s-dq", { status: "lost" }),
    opp("10", "s-visit", { contact: { id: "c-10", name: "No Contact" } }),
  ];
  const p = planImport("cl", opps, stages, [], NOW);
  assertEquals(p.counts.left_new, 4);
  assertEquals(p.counts.unknown_stage, 1);
  assertEquals(p.unknown_names, { Parked: 1 });
  assertEquals(p.counts.no_contact, 1);
  assertEquals(p.counts.insert, { site_visit: 1, quote_sent: 1, won: 1, not_qualified: 1 });
  assertEquals(p.updates.length, 0);
  for (const r of p.inserts as any[]) {
    assertEquals(r.follow_status, "in_ghl");        // never in Call now, no new-lead text
    assertEquals(r.client_next_at, undefined);      // no follow-up / visit reminder
    assertEquals(r.client_log.length, 1);
    assertEquals(r.client_log[0].by, "Mr Priceless");
    assertEquals(r.client_log[0].team, true);
    assertEquals(r.client_log[0].note, NOTE);
    assertEquals(r.client_log[0].stage, r.client_stage);
    assertEquals(r.lead_created_at, "2026-11-01T00:00:00.000Z");
  }
  const q: any = p.inserts.find((r: any) => r.client_stage === "quote_sent");
  assertEquals([q.quote_amount, q.quote_sent_at, q.quote_chased_at], [8500, "2026-11-05T00:00:00.000Z", NOW]);   // no quote chase
  const w: any = p.inserts.find((r: any) => r.client_stage === "won");
  assertEquals([w.job_value, w.ghl_status, w.client_stage_at], [12000, "won", "2026-11-20T00:00:00.000Z"]);
  const d: any = p.inserts.find((r: any) => r.client_stage === "not_qualified");
  assertEquals(d.lost_reason, "Marked not a fit in GoHighLevel (Disqualified)");
});

Deno.test("leads already in move forward only, and never over a stage picked in the app", () => {
  const rows = [
    { id: "r1", external_lead_id: "ghl:1", follow_status: "new", client_log: [] },                                      // -> site visit
    { id: "r2", external_lead_id: "ghl:2", follow_status: "new", client_stage: "lost", client_log: [{ at: "x", stage: "lost" }] },  // client picked
    { id: "r3", external_lead_id: "ghl:3", follow_status: "in_ghl", status: "Quote sent", client_log: [] },             // already further on
    { id: "r4", external_lead_id: "ghl:4", follow_status: "unreachable", client_log: [] },                              // lost to us, won in GHL
    { id: "r5", external_lead_id: "meta:9000000000001", phone: "021 000 0005", lead_created_at: "2026-11-01T02:00:00Z", follow_status: "new", client_log: [] },
    { id: "r6", external_lead_id: "meta:9000000000002", phone: "021 000 0006", lead_created_at: "2026-07-01T00:00:00Z", follow_status: "new", client_log: [] },  // same phone, months apart
    { id: "r7", external_lead_id: "ghl:7", follow_status: "old", client_log: [] },
  ];
  const opps = [
    opp("1", "s-visit"), opp("2", "s-visit"), opp("3", "s-visit"),
    opp("4", "s-won", { status: "won", monetaryValue: 5000 }),
    opp("5", "s-qto"), opp("6", "s-contact"), opp("7", "s-visit"),
  ];
  const p = planImport("cl", opps, stages, rows, NOW);
  const by = Object.fromEntries(p.updates.map((u) => [u.id, u.patch as any]));
  assertEquals(Object.keys(by).sort(), ["r1", "r4", "r5", "r7"]);
  assertEquals(by.r1.client_stage, "site_visit");
  assertEquals(by.r1.client_log, [{ at: "2026-11-05T00:00:00.000Z", stage: "site_visit", by: "Mr Priceless", team: true, note: NOTE, from: "new" }]);
  assertEquals([by.r1.client_next_at, by.r1.client_call_due_at], [null, null]);
  assertEquals([by.r4.client_stage, by.r4.job_value], ["won", 5000]);
  assertEquals([by.r5.client_stage, by.r5.ghl_opp_id, by.r5.ghl_contact_id], ["quote_to_send", "5", "c-5"]);   // the Meta lead, matched by phone
  assertEquals(by.r7.follow_status, "in_ghl");   // old leads don't show in the app otherwise
  assertEquals(p.counts.kept_picked, 1);
  assertEquals(p.counts.kept_ahead, 1);
  assertEquals(p.counts.insert, { call_scheduled: 1 });   // r6 is too far apart in time, so it's its own lead
});

Deno.test("one person with two opportunities: the latest counts once", () => {
  const a = opp("1", "s-visit", { updatedAt: "2026-11-02T00:00:00Z" });
  const b = opp("2", "s-qsent", { updatedAt: "2026-11-09T00:00:00Z", contactId: "c-1", contact: { id: "c-1", name: "Pat", phone: "+64 21 000 0001" } });
  const p = planImport("cl", [a, b], stages, [], NOW);
  assertEquals(p.inserts.length, 1);
  assertEquals((p.inserts[0] as any).client_stage, "quote_sent");
  assertEquals(p.counts.duplicate, 1);
});

Deno.test("open leads that haven't moved in GHL for 90+ days stay out unless asked for; closed ones come in at any age", () => {
  const old = { createdAt: "2026-03-01T00:00:00Z", lastStageChangeAt: "2026-04-01T00:00:00Z", updatedAt: "2026-04-01T00:00:00Z" };
  const opps = [
    opp("1", "s-visit", old),                                         // open, stale -> left out
    opp("2", "s-qsent", old),                                         // open, stale -> left out
    opp("3", "s-won", { ...old, status: "won", lastStatusChangeAt: "2026-04-02T00:00:00Z" }),  // won, old -> in
    opp("4", "s-stuck", { ...old, status: "lost", lastStatusChangeAt: "2026-04-03T00:00:00Z" }), // lost, old -> in
    opp("5", "s-visit"),                                              // open, recent -> in
  ];
  const p = planImport("cl", opps, stages, [], NOW);
  assertEquals(p.counts.old_open, { site_visit: 1, quote_sent: 1 });
  assertEquals(p.inserts.map((r: any) => r.external_lead_id).sort(), ["ghl:3", "ghl:4", "ghl:5"]);
  assertEquals(p.counts.insert, { won: 1, lost: 1, site_visit: 1 });
  const all = planImport("cl", opps, stages, [], NOW, { keepOldOpen: true });
  assertEquals(all.counts.old_open, { site_visit: 1, quote_sent: 1 });
  assertEquals(all.inserts.length, 5);
  // An old open lead already in the app still moves forward (it's on their board anyway).
  const rows = [{ id: "r1", phone: "+64 21 000 0001", email: "", lead_created_at: "2026-03-01T00:00:00Z", follow_status: "new", client_log: [] }];
  const up = planImport("cl", [opp("1", "s-visit", old)], stages, rows, NOW);
  assertEquals(up.updates.length, 1);
  assertEquals(up.counts.old_open, {});
});
