import { assertEquals } from "jsr:@std/assert@1";
import { addDays, dailyRow, dayIn, leadsFrom, objectRow, plainMetaError, totalsFrom, windows } from "./logic.ts";

Deno.test("leads: 'lead' wins, then the instant form, then the pixel", () => {
  assertEquals(leadsFrom([{ action_type: "onsite_conversion.lead_grouped", value: "3" }, { action_type: "lead", value: "4" }]), 4);
  assertEquals(leadsFrom([{ action_type: "link_click", value: "9" }, { action_type: "onsite_conversion.lead_grouped", value: "2" }]), 2);
  assertEquals(leadsFrom([{ action_type: "offsite_conversion.fb_pixel_lead", value: "1" }]), 1);
  assertEquals(leadsFrom([{ action_type: "link_click", value: "9" }]), 0);
  assertEquals(leadsFrom(undefined), 0);
});

Deno.test("days and windows include today", () => {
  assertEquals(addDays("2026-03-01", -1), "2026-02-28");
  assertEquals(addDays("2026-12-31", 1), "2027-01-01");
  const w = windows("2026-11-30");
  assertEquals(w["7d"], { since: "2026-11-24", until: "2026-11-30" });
  assertEquals(w["30d"], { since: "2026-11-01", until: "2026-11-30" });
  assertEquals(w.daily.since, "2026-10-02");
  // 11:30am UTC on 30 Nov is already 1 Dec in Auckland.
  assertEquals(dayIn("Pacific/Auckland", new Date("2026-11-30T11:30:00Z")), "2026-12-01");
  assertEquals(dayIn("America/Los_Angeles", new Date("2026-11-30T11:30:00Z")), "2026-11-30");
  assertEquals(dayIn("Not/AZone", new Date("2026-11-30T11:30:00Z")), "2026-11-30");
});

Deno.test("totals: numbers tidied, frequency worked out when Meta leaves it off", () => {
  const t = totalsFrom({ spend: "123.456", impressions: "10000", reach: "4000", clicks: "250", inline_link_clicks: "180", actions: [{ action_type: "lead", value: "7" }] });
  assertEquals(t, { spend: 123.46, impressions: 10000, reach: 4000, frequency: 2.5, clicks: 250, link_clicks: 180, leads: 7 });
  const z = totalsFrom({});
  assertEquals(z.spend, 0);
  assertEquals(z.reach, null);
  assertEquals(z.frequency, null);
});

Deno.test("rows", () => {
  const d = dailyRow("c1", { date_start: "2026-11-29", spend: "10", impressions: "500", reach: "300", clicks: "9", inline_link_clicks: "5" });
  assertEquals(d.day, "2026-11-29");
  assertEquals(d.leads, 0);
  const a = objectRow("c1", "ad", "7d", { ad_id: "123", ad_name: "Driveway video", adset_name: "Broad", campaign_name: "Leads", spend: "50", frequency: "1.8" }, "ACTIVE");
  assertEquals([a.object_id, a.name, a.adset, a.campaign, a.status, a.frequency], ["123", "Driveway video", "Broad", "Leads", "ACTIVE", 1.8]);
  const c = objectRow("c1", "campaign", "30d", { campaign_id: "9", campaign_name: "Leads" });
  assertEquals([c.object_id, c.name, c.status], ["9", "Leads", null]);
});

Deno.test("Meta errors in plain words", () => {
  assertEquals(plainMetaError({ code: 190, message: "x" }, 400).includes("expired"), true);
  assertEquals(plainMetaError({ code: 17, message: "User request limit reached" }, 400).includes("too often"), true);
  assertEquals(plainMetaError({ code: 100, message: "Object with ID 'act_1' does not exist, cannot be loaded due to missing permissions" }, 400).includes("ad account ID"), true);
  assertEquals(plainMetaError({}, 500), "Meta returned 500");
});

import { META_BUSY, metaRetryable, metaTooBig } from "./logic.ts";
Deno.test("Meta being busy is asked again and called busy, not a broken account", () => {
  const busy = { message: "Service temporarily unavailable", type: "OAuthException", is_transient: true, code: 2 };
  assertEquals(metaRetryable(busy, 503), true);
  assertEquals(plainMetaError(busy, 503), META_BUSY);
  assertEquals(metaRetryable({ code: 1, message: "An unknown error occurred" }, 500), true);
  assertEquals(metaRetryable(undefined, 502), true); // no error body at all
  assertEquals(plainMetaError(undefined, 502), META_BUSY);
  // Not asked again straight away: too much data (smaller pages instead), limits, a broken account.
  const big = { code: 1, message: "Please reduce the amount of data you're asking for, then retry your request" };
  assertEquals(metaTooBig(big), true);
  assertEquals(metaRetryable(big, 500), false);
  assertEquals(plainMetaError(big, 500).includes("smaller pages"), true);
  assertEquals(metaRetryable({ code: 17, message: "User request limit reached" }, 400), false);
  assertEquals(metaRetryable({ code: 100, message: "does not exist" }, 400), false);
  assertEquals(metaRetryable({ code: 190, message: "expired" }, 400), false);
});

import { adSpikes } from "./logic.ts";
Deno.test("spikes: cost per lead jumping on a live ad is flagged, normal ones aren't", () => {
  const a30 = [
    { object_id: "v", name: "Driveway video", campaign: "Leads", status: "ACTIVE", spend: 600, leads: 18 },  // was ~$22 a lead
    { object_id: "s", name: "Static", status: "ACTIVE", spend: 300, leads: 10 },
    { object_id: "p", name: "Paused one", status: "PAUSED", spend: 400, leads: 10 },
    { object_id: "n", name: "New ad", status: "ACTIVE", spend: 90, leads: 1 },
    { object_id: "z", name: "Gone quiet", status: "ACTIVE", spend: 260, leads: 8 },
  ];
  const s = adSpikes({
    "3d": [{ object_id: "v", spend: 170, leads: 2 }, { object_id: "s", spend: 30, leads: 1 }, { object_id: "p", spend: 200, leads: 0 }, { object_id: "n", spend: 60, leads: 0 }],
    "7d": [{ object_id: "v", spend: 240, leads: 4 }, { object_id: "s", spend: 70, leads: 2 }, { object_id: "z", spend: 80, leads: 0 }],
    "30d": a30,
  }, 50);
  assertEquals(s.map((x) => [x.ad_id, x.kind, x.win]), [["z", "no_leads", "7d"], ["v", "cpl_up", "3d"]]);
  const v = s.find((x) => x.ad_id === "v")!;
  assertEquals([v.recent_cpl, v.base_cpl, v.ratio], [85, 26.88, 3.16]);
  // Under the client's target it's not worth a flag even if it doubled.
  assertEquals(adSpikes({ "3d": [{ object_id: "v", spend: 60, leads: 2 }], "7d": [], "30d": [{ object_id: "v", status: "ACTIVE", spend: 300, leads: 22 }] }, 80).length, 0);
});
