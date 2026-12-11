import { assertEquals } from "jsr:@std/assert@1";
import { buildEvent, normEmail, normPhone, sha256, tooOld } from "./capi.ts";

Deno.test("phone numbers get the country code", () => {
  assertEquals(normPhone("021 123 4567"), "64211234567");
  assertEquals(normPhone("+64 21 123 4567"), "64211234567");
  assertEquals(normPhone("0412 345 678"), "61412345678");
  assertEquals(normPhone("123"), "");
  assertEquals(normPhone(""), "");
});

Deno.test("emails are trimmed, lower case and checked", () => {
  assertEquals(normEmail("  Bob@Example.CO.NZ "), "bob@example.co.nz");
  assertEquals(normEmail("not an email"), "");
});

Deno.test("an event has the CRM fields Meta needs", async () => {
  const now = Date.parse("2026-12-11T00:00:00Z");
  const ev = { id: 1, meta_lead_id: "1234567890123456", stage: "won", event_name: "Job won", event_time: "2026-12-10T00:00:00Z", value: 12000 };
  const out: any = await buildEvent(ev, { phone: "021 123 4567", email: "a@b.co", lead_created_at: "2026-12-09T00:00:00Z" }, now);
  assertEquals(out.action_source, "system_generated");
  assertEquals(out.event_name, "Job won");
  assertEquals(out.user_data.lead_id, 1234567890123456);
  assertEquals(out.user_data.ph, [await sha256("64211234567")]);
  assertEquals(out.user_data.em, [await sha256("a@b.co")]);
  assertEquals(out.custom_data, { event_source: "crm", lead_event_source: "Mr Priceless CRM", value: 12000, currency: "NZD" });
  assertEquals(out.event_time, Date.parse("2026-12-10T00:00:00Z") / 1000);
});

Deno.test("the raw lead lands just after the lead came in, never in the future", async () => {
  const now = Date.parse("2026-12-11T00:00:00Z");
  const lead = { lead_created_at: "2026-12-10T00:00:00Z" };
  const raw: any = await buildEvent({ id: 1, meta_lead_id: "123456789012345", stage: "lead", event_name: "Lead", event_time: "2026-12-10T00:00:00Z", value: null }, lead, now);
  assertEquals(raw.event_time, Date.parse("2026-12-10T00:00:01Z") / 1000);
  assertEquals(raw.user_data.ph, undefined);
  assertEquals(raw.custom_data.value, undefined);
  const later: any = await buildEvent({ id: 2, meta_lead_id: "123456789012345", stage: "site_visit", event_name: "Site visit booked", event_time: "2026-12-12T00:00:00Z", value: null }, lead, now);
  assertEquals(later.event_time, now / 1000);
});

Deno.test("events near Meta's 7-day limit are skipped", () => {
  const now = Date.parse("2026-12-11T00:00:00Z");
  const ev = (at: string) => ({ id: 1, meta_lead_id: "1", stage: "lead", event_name: "Lead", event_time: at, value: null });
  assertEquals(tooOld(ev("2026-12-10T00:00:00Z"), now), false);
  assertEquals(tooOld(ev("2026-12-03T12:00:00Z"), now), true);
});
