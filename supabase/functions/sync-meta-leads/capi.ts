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
export type LeadContact = { id?: string | null; phone?: string | null; email?: string | null; name?: string | null; city?: string | null; lead_created_at?: string | null; created_at?: string | null };

// Names and places the way Meta wants them before hashing: lower case, letters only (UTF-8 kept, e.g. macrons).
export const normName = (s: string) => String(s || "").normalize("NFC").toLowerCase().replace(/[^\p{L}]/gu, "");
export function splitName(full: string) {
  const parts = String(full || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length || /^no name$/i.test(String(full || "").trim())) return { fn: "", ln: "" };
  return { fn: normName(parts[0]), ln: parts.length > 1 ? normName(parts[parts.length - 1]) : "" };
}

// One event for Meta. The raw lead's time is nudged a second after the lead came in
// (Meta drops events that aren't after the lead), and never later than now.
export async function buildEvent(ev: CrmEvent, lead: LeadContact | undefined, now = Date.now()) {
  const leadAt = Date.parse(lead?.lead_created_at || lead?.created_at || "") || 0;
  let t = Date.parse(ev.event_time) || now;
  if (leadAt && t <= leadAt) t = leadAt + 1000;
  t = Math.min(t, now);
  // The lead ID stays as its digits here: Facebook lead IDs can be longer than JavaScript numbers hold
  // exactly, so eventsBody writes them into the request as a whole number (Meta wants an int64).
  const user_data: Record<string, unknown> = { lead_id: String(ev.meta_lead_id).replace(/\D/g, "") };
  const ph = normPhone(lead?.phone || ""), em = normEmail(lead?.email || "");
  if (ph) user_data.ph = [await sha256(ph)];
  if (em) user_data.em = [await sha256(em)];
  // Extra match keys (they lift the match quality score; the lead ID still does the real matching).
  const { fn, ln } = splitName(lead?.name || "");
  if (fn) user_data.fn = [await sha256(fn)];
  if (ln) user_data.ln = [await sha256(ln)];
  const ct = normName(lead?.city || "");
  if (ct) user_data.ct = [await sha256(ct)];
  user_data.country = [await sha256(ph.startsWith("61") ? "au" : "nz")];
  if (lead?.id) user_data.external_id = [await sha256(String(lead.id))];
  const custom_data: Record<string, unknown> = { event_source: "crm", lead_event_source: LEAD_EVENT_SOURCE };
  if (ev.stage === "won" && ev.value && ev.value > 0) { custom_data.value = Number(ev.value); custom_data.currency = "NZD"; }
  return { event_name: ev.event_name, event_time: Math.floor(t / 1000), action_source: "system_generated", user_data, custom_data };
}

// The request body for /{dataset}/events, with each lead_id as a bare whole number of exactly its digits.
export function eventsBody(data: unknown[], accessToken: string) {
  return JSON.stringify({ data, access_token: accessToken }).replace(/"lead_id":"(\d{1,25})"/g, '"lead_id":$1');
}

export const tooOld = (ev: CrmEvent, now = Date.now()) => (Date.parse(ev.event_time) || now) < now - MAX_AGE_MS + 3600e3;

// ---- Facebook lead IDs for leads that came in another way (sql/176) ----
// A lead that came in through GHL (or was typed in) is the same person as a
// Facebook form lead when the phone (last 9 digits) or email matches and they
// came in within LINK_WINDOW_MS of each other. Each Facebook lead goes to one
// lead only, the closest in time; leads that already have one are left alone.
export const LINK_WINDOW_MS = 7 * 86400e3;
export type LinkRow = { id: string; external_lead_id?: string | null; meta_lead_id?: string | null; phone?: string | null; email?: string | null; lead_created_at?: string | null; created_at?: string | null };
export type MetaLead = { id: string; phone?: string | null; email?: string | null; created_at: string };
const l9 = (p: any) => String(p || "").replace(/\D/g, "").slice(-9);
export const metaIdOf = (r: LinkRow) => (/^meta:(\d{10,25})$/.exec(String(r.external_lead_id || "")) || [])[1] || (/^\d{10,25}$/.test(String(r.meta_lead_id || "")) ? String(r.meta_lead_id) : null);
export function pickLinks(rows: LinkRow[], metaLeads: MetaLead[]) {
  const used = new Set(rows.map(metaIdOf).filter(Boolean) as string[]);
  const free = metaLeads.filter((m) => /^\d{10,25}$/.test(String(m.id)) && !used.has(String(m.id)));
  const at = (s: any) => Date.parse(s || "") || 0;
  // Each pair that could match, closest in time first.
  const pairs: { row: LinkRow; m: MetaLead; gap: number }[] = [];
  for (const r of rows) {
    if (metaIdOf(r)) continue;
    const ph = l9(r.phone), em = String(r.email || "").trim().toLowerCase(), t = at(r.lead_created_at || r.created_at);
    if (ph.length !== 9 && !em) continue;
    for (const m of free) {
      const same = (ph.length === 9 && l9(m.phone) === ph) || (em && String(m.email || "").trim().toLowerCase() === em);
      if (!same) continue;
      const gap = Math.abs(at(m.created_at) - t);
      if (gap <= LINK_WINDOW_MS) pairs.push({ row: r, m, gap });
    }
  }
  pairs.sort((a, b) => a.gap - b.gap);
  const done = new Set<string>(), out: { id: string; meta_lead_id: string }[] = [];
  for (const p of pairs) {
    if (done.has(p.row.id) || used.has(String(p.m.id))) continue;
    done.add(p.row.id); used.add(String(p.m.id));
    out.push({ id: p.row.id, meta_lead_id: String(p.m.id) });
  }
  return out;
}
