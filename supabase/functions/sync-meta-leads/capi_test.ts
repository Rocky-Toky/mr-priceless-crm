import { assertEquals } from "jsr:@std/assert@1";
import { buildEvent, eventsBody, normEmail, normName, normPhone, pickLinks, sha256, splitName, tooOld } from "./capi.ts";

Deno.test("long Facebook lead IDs reach Meta exactly", async () => {
  const now = Date.parse("2026-12-11T00:00:00Z");
  const id = "120212345678901234";   // 18 digits: more than a JavaScript number holds exactly
  const ev = { id: 1, meta_lead_id: id, stage: "lead", event_name: "Lead", event_time: "2026-12-10T00:00:00Z", value: null };
  const body = eventsBody([await buildEvent(ev, { phone: "021 123 4567" }, now)], "tok");
  assertEquals(body.includes(`"lead_id":${id},`) || body.includes(`"lead_id":${id}}`), true);
  assertEquals(body.includes(`"lead_id":"`), false);
  assertEquals(JSON.parse(body).access_token, "tok");
});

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
  assertEquals(out.user_data.lead_id, "1234567890123456");
  assertEquals(JSON.parse(eventsBody([out], "tok")).data[0].user_data.lead_id, 1234567890123456);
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

Deno.test("names, city, country and our lead id go along hashed", async () => {
  const now = Date.parse("2026-12-11T00:00:00Z");
  const ev = { id: 1, meta_lead_id: "1234567890123456", stage: "site_visit", event_name: "Site visit booked", event_time: "2026-12-10T00:00:00Z", value: null };
  const out: any = await buildEvent(ev, { id: "lead-1", name: "Mary-Jane O'Brien", city: "New Plymouth", phone: "021 123 4567", lead_created_at: "2026-12-09T00:00:00Z" }, now);
  assertEquals(out.user_data.fn, [await sha256("maryjane")]);
  assertEquals(out.user_data.ln, [await sha256("obrien")]);
  assertEquals(out.user_data.ct, [await sha256("newplymouth")]);
  assertEquals(out.user_data.country, [await sha256("nz")]);
  assertEquals(out.user_data.external_id, [await sha256("lead-1")]);
  const au: any = await buildEvent(ev, { name: "No name", phone: "0412 345 678" }, now);
  assertEquals(au.user_data.fn, undefined);
  assertEquals(au.user_data.country, [await sha256("au")]);
  assertEquals(splitName("Cher"), { fn: "cher", ln: "" });
  assertEquals(normName("Tāne"), "tāne");
});

Deno.test("GHL leads get the Facebook lead of the same person at about the same time", () => {
  const rows = [
    { id: "a", external_lead_id: "ghl:1", phone: "+64 21 111 2222", lead_created_at: "2026-12-01T00:00:00Z" },
    { id: "b", external_lead_id: "ghl:2", email: "Sam@X.nz", lead_created_at: "2026-12-02T00:00:00Z" },
    { id: "c", external_lead_id: "ghl:3", phone: "021 333 4444", lead_created_at: "2026-10-01T00:00:00Z" },   // too far from the Facebook lead
    { id: "d", external_lead_id: "meta:9000000000001", phone: "021 555 6666", lead_created_at: "2026-12-03T00:00:00Z" },
    { id: "e", external_lead_id: "ghl:4", phone: "021 555 6666", lead_created_at: "2026-12-03T00:05:00Z" },  // its Facebook lead is already used by d
    { id: "f", external_lead_id: "ghl:5", meta_lead_id: "9000000000009", phone: "021 777 8888", lead_created_at: "2026-12-04T00:00:00Z" },
  ];
  const meta = [
    { id: "9000000000002", phone: "0211112222", created_at: "2026-12-01T00:01:00Z" },
    { id: "9000000000003", email: "sam@x.nz", created_at: "2026-12-02T03:00:00Z" },
    { id: "9000000000004", phone: "021 333 4444", created_at: "2026-11-20T00:00:00Z" },
    { id: "9000000000001", phone: "021 555 6666", created_at: "2026-12-03T00:00:00Z" },
    { id: "9000000000005", phone: "021 777 8888", created_at: "2026-12-04T00:00:00Z" },
  ];
  assertEquals(pickLinks(rows, meta), [{ id: "a", meta_lead_id: "9000000000002" }, { id: "b", meta_lead_id: "9000000000003" }]);
});

Deno.test("two GHL leads of one person: each Facebook lead goes to the closest one", () => {
  const rows = [
    { id: "old", external_lead_id: "ghl:1", phone: "021 111 2222", lead_created_at: "2026-12-01T00:00:00Z" },
    { id: "new", external_lead_id: "ghl:2", phone: "021 111 2222", lead_created_at: "2026-12-05T00:00:00Z" },
  ];
  const meta = [{ id: "9000000000010", phone: "021 111 2222", created_at: "2026-12-05T00:02:00Z" }];
  assertEquals(pickLinks(rows, meta), [{ id: "new", meta_lead_id: "9000000000010" }]);
});
