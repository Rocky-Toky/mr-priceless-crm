// Conversions API for CRM (sql/175): sends each Meta lead's stage moves in the
// client's app back to Meta, so it can learn which leads become jobs.
// Payload per Meta's "Conversions API for CRM integration" guide:
// action_source system_generated, user_data.lead_id (+ hashed phone / email),
// custom_data { event_source: "crm", lead_event_source }.

export const LEAD_EVENT_SOURCE = "Mr Priceless CRM";
export const MAX_AGE_MS = 7 * 86400e3;   // Meta drops anything older
export const MAX_TRIES = 5;
export const BATCH = 50;

export async function sha256(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Meta wants phone numbers as digits with the country code: 021 123 4567 -> 64211234567.
export function normPhone(raw: string) {
  let d = String(raw || "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = (/^04\d{8}$/.test(d) ? "61" : "64") + d.slice(1);   // 04xx xxx xxx = an Australian mobile
  return d.length >= 8 ? d : "";
}
export function normEmail(raw: string) {
  const e = String(raw || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : "";
}

export type CrmEvent = { id: number; meta_lead_id: string; stage: string; event_name: string; event_time: string; value: number | null };
export type LeadContact = { phone?: string | null; email?: string | null; lead_created_at?: string | null; created_at?: string | null };

// One event for Meta. The raw lead's time is nudged a second after the lead came in
// (Meta drops events that aren't after the lead), and never later than now.
export async function buildEvent(ev: CrmEvent, lead: LeadContact | undefined, now = Date.now()) {
  const leadAt = Date.parse(lead?.lead_created_at || lead?.created_at || "") || 0;
  let t = Date.parse(ev.event_time) || now;
  if (leadAt && t <= leadAt) t = leadAt + 1000;
  t = Math.min(t, now);
  const user_data: Record<string, unknown> = { lead_id: Number(ev.meta_lead_id) };
  const ph = normPhone(lead?.phone || ""), em = normEmail(lead?.email || "");
  if (ph) user_data.ph = [await sha256(ph)];
  if (em) user_data.em = [await sha256(em)];
  const custom_data: Record<string, unknown> = { event_source: "crm", lead_event_source: LEAD_EVENT_SOURCE };
  if (ev.stage === "won" && ev.value && ev.value > 0) { custom_data.value = Number(ev.value); custom_data.currency = "NZD"; }
  return { event_name: ev.event_name, event_time: Math.floor(t / 1000), action_source: "system_generated", user_data, custom_data };
}

export const tooOld = (ev: CrmEvent, now = Date.now()) => (Date.parse(ev.event_time) || now) < now - MAX_AGE_MS + 3600e3;
