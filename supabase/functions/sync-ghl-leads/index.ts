// Edge Function: sync-ghl-leads
// Brings every new lead from each client's GoHighLevel into client_leads, so
// the Lead Follow Up queue has it within minutes and our caller can ring
// them - with where they are and what they picked on the form. Uses the same
// per-client GHL key as ghl-report-data (client_ghl, service role only).
//
//   Scheduled (sql/078 pg_cron, every 5 minutes): header x-cron-secret
//     matches app_secrets.leads_cron_secret.
//   Signed-in allowlisted user, body { action: "sync" }: the same, now.
//   Cron secret + { action: "portal_push", lead_id }: mirror a client's own
//     move in their portal into their GoHighLevel (see pushPortalStage).
//
// Where leads come from, for each client, looking back 3 days:
//   - every opportunity created (the usual Meta -> GHL route), and
//   - every new contact that's a lead but never got an opportunity (needs
//     the key to have Contacts access; without it, only opportunities).
// Each new lead's contact is then read for their address and form answers
// (custom fields, named from the location's field list). A lead is skipped
// if it's already in (same opportunity or contact), or the same phone or
// email came in for that client in the last 14 days. lead_sync_status
// records how each client's last sync went. Logs carry counts only.

import { createClient } from "npm:@supabase/supabase-js@2";
import { planImport } from "./history.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });

const GHL = "https://services.leadconnectorhq.com";
const GHL_VERSION = "2021-07-28";
const WINDOW_MS = 3 * 86400e3;
const MAX_DETAIL_READS = 15; // contact look-ups per client per run; anything left gets its details on the next run
const RUN_BUDGET_MS = 100e3;  // stop starting new work well before the function's time limit
const PARALLEL = 4;           // clients synced at once

class GhlError extends Error { constructor(msg: string, public status: number) { super(msg); } }
async function ghl(path: string, token: string, init: RequestInit = {}, version = GHL_VERSION) {
  const res = await fetch(GHL + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, Version: version, Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new GhlError(res.status === 401 ? "GHL rejected the key" : String(Array.isArray(body?.message) ? body.message.join(", ") : body?.message || `GHL returned ${res.status}`), res.status);
  return body;
}

const createdAt = (o: any) => new Date(o.createdAt || o.dateAdded || 0).getTime();
// A deal's won / lost state and value in their GHL, onto our lead (only what
// changed, so nothing is rewritten each run): won shows as "Job won" with its
// value in the client's portal (portal_lead_stage, sql/113).
function wonPatch(o: any, r: any) {
  const st = String(o.status || "open").toLowerCase(), value = Number(o.monetaryValue) || null;
  const p: any = {};
  if (st === "won") {
    if (r.ghl_status !== "won") { p.ghl_status = "won"; p.ghl_closed_at = o.lastStatusChangeAt || o.updatedAt || new Date().toISOString(); }
    if (value !== (r.ghl_value == null ? null : Number(r.ghl_value))) p.ghl_value = value;
  } else if (r.ghl_status && r.ghl_status !== st) { p.ghl_status = st; p.ghl_closed_at = st === "open" ? null : (o.lastStatusChangeAt || new Date().toISOString()); }
  return p;
}

// Every opportunity in the location (for the backlog sitting in Rep to
// contact / Stuck, whatever its age).
async function allOpportunities(locationId: string, token: string) {
  const out: any[] = [];
  let query = `location_id=${encodeURIComponent(locationId)}&limit=100`;
  for (let page = 0; page < 60; page++) {
    const body = await ghl(`/opportunities/search?${query}`, token);
    const batch = body?.opportunities || [];
    out.push(...batch);
    if (!batch.length || batch.length < 100) break;
    const meta = body?.meta || {};
    if (meta.startAfterId && meta.startAfter != null) query = `location_id=${encodeURIComponent(locationId)}&limit=100&startAfterId=${encodeURIComponent(meta.startAfterId)}&startAfter=${encodeURIComponent(meta.startAfter)}`;
    else if (meta.nextPage) query = `location_id=${encodeURIComponent(locationId)}&limit=100&page=${encodeURIComponent(meta.nextPage)}`;
    else break;
  }
  return out;
}
// The stages Carmen works from: anyone sitting here gets a call.
const QUEUE_STAGE = /rep\s*to\s*contact|\bstuck\b/i;
const OPEN_FOLLOW = new Set(["new", "no_answer", "call_back"]);

// The newest contacts (newest first), for leads that never got an opportunity.
// Returns null when the key can't read contacts.
async function recentContacts(locationId: string, token: string) {
  try {
    const body = await ghl(`/contacts/search`, token, {
      method: "POST",
      body: JSON.stringify({ locationId, page: 1, pageLimit: 100, sort: [{ field: "dateAdded", direction: "desc" }] }),
    });
    const since = Date.now() - WINDOW_MS;
    return (body?.contacts || []).filter((c: any) => createdAt(c) >= since);
  } catch (e) {
    if (e instanceof GhlError && (e.status === 401 || e.status === 403)) return null;
    throw e;
  }
}

const digits = (s: string) => String(s || "").replace(/\D/g, "").slice(-9); // last 9 digits: ignores +64 / 0 prefixes
const clean = (s: unknown, n = 200) => String(s ?? "").trim().slice(0, n);
const nameOf = (c: any, o: any = {}) => clean(c.name || c.contactName || [c.firstName, c.lastName].filter(Boolean).join(" ") || o.name);
// A contact counts as a lead (rather than a supplier or an old customer
// someone typed in) when GHL calls it one or it came from a form or ad.
const looksLikeLead = (c: any) => String(c.type || "").toLowerCase() === "lead" || /facebook|meta|instagram|form|survey|lead|website|google|funnel|\bads?\b/i.test(String(c.source || "") + " " + (c.tags || []).join(" "));

function valueText(v: any): string {
  if (v == null) return "";
  if (Array.isArray(v)) return v.map(valueText).filter(Boolean).join(", ");
  if (typeof v === "object") return valueText(v.value ?? v.name ?? v.url ?? Object.values(v).join(" "));
  return String(v).trim();
}

// Address and form answers from the contact itself.
// What a form submission holds besides the answers: who they are, and the
// tracking GHL and Facebook add. Matched loosely on the key.
const SUBMISSION_NOISE = /^(event_?data|fields_?ori|signature|form_?id|location_?id|contact_?id|id|type|product_?type|source|last_?attribution|attribution|facebook_?(lead_?id|form_?id|page|ad)|lead_?id|ad_?(set)?_?(id|name)|campaign|timezone|time_?zone|ip|user_?agent|session|captcha|recaptcha|page|url|referrer|medium|utm_|fbclid|gclid|full_?name|first_?name|last_?name|name|email|e_?mail|phone|phone_?number|mobile|terms|consent|privacy|submission|created|date_?added|is_?organic|platform|__)/i;
const ADDRESS_KEYS: Record<string, string> = { address: "street", address1: "street", street_address: "street", full_address: "street", street: "street", city: "city", suburb: "suburb", town: "city", postal_code: "postal", post_code: "postal", postcode: "postal", zip: "postal", zip_code: "postal", state: "state", region: "state", province: "state" };
// The client's own custom fields we fill when Carmen books a job.
const ADDRESS_FIELD = /address|job\s*(site|location)|site\s*location|property\s*location/i;
const SCOPE_FIELD = /scope|job\s*(description|details|info)|work\s*(required|needed|description|details)|project\s*(description|details)|what\s*(they|the\s*customer)\s*(want|need)/i;
const LOCATION_QUESTION = /(what|which)_(area|suburb|town|city|region)|suburb|where_(is|are|abouts)|whereabouts|location|located|property_in|address|postcode|post_code/;
// Facebook sends multiple-choice answers as slugs ("next_3_months").
const tidyAnswer = (a: string) => { const t = a.replace(/_+/g, " ").replace(/\s+/g, " ").trim(); return t === t.toLowerCase() ? t.charAt(0).toUpperCase() + t.slice(1) : t; };
const humanise = (k: string) => k.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().replace(/^./, (c) => c.toUpperCase());
const keyOf = (k: string) => k.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

// Which ad they came from, out of GHL's attribution blobs (contact and
// submission). Key names vary, so match loosely.
function adInfoFrom(...blobs: any[]) {
  const out: Record<string, string> = {};
  const take = (k: string, v: any) => { const t = clean(valueText(v), 160); if (t && !out[k]) out[k] = t; };
  for (const b of blobs) {
    if (!b || typeof b !== "object") continue;
    for (const [k, v] of Object.entries(b)) {
      const lk = k.toLowerCase().replace(/[^a-z]/g, "");
      if (v && typeof v === "object") continue;
      if (/^(adid|fbadid|metaadid)$/.test(lk)) take("ad_id", v);
      else if (/^(adname|ad)$/.test(lk)) take("ad", v);
      else if (/^(adsetname|adset|adgroupname|adgroup)$/.test(lk)) take("adset", v);
      else if (/^(adsetid|adgroupid)$/.test(lk)) take("adset_id", v);
      else if (/^(campaignname|campaign|utmcampaign)$/.test(lk)) take("campaign", v);
      else if (/^(campaignid|utmcampaignid)$/.test(lk)) take("campaign_id", v);
      else if (/^(utmcontent)$/.test(lk)) take("content", v);
      else if (/^(gclid|gbraid|wbraid)$/.test(lk)) take("gclid", v);
      else if (/^(utmsource|source|sessionsource|medium|utmmedium)$/.test(lk) && /google|adwords/i.test(valueText(v))) take("source", v);
    }
  }
  return out;
}

// Every question/answer pair in a submission, whatever shape it's in:
// Facebook's field_data list ({ name, values }), a custom field list
// ({ id, value }), or plain key: value.
function submissionPairs(raw: any, names: Map<string, string>, out: { key: string; q: string; a: string }[] = [], depth = 0) {
  if (raw == null || depth > 4) return out;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const key = String(item.name ?? item.key ?? item.fieldKey ?? item.field ?? item.id ?? item.question ?? item.label ?? "");
        const label = String(item.question ?? item.label ?? names.get(item.id) ?? names.get(key) ?? "");
        const value = item.values ?? item.value ?? item.answer ?? item.fieldValue;
        if (key || label) { const a = clean(valueText(value), 600); if (a) out.push({ key, q: label || humanise(key), a }); }
        else submissionPairs(item, names, out, depth + 1);
      }
    }
    return out;
  }
  if (typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (/^(field_?data|fields|answers|custom_?fields|facebook_?lead_?submission_?details|lead_?details|data)$/i.test(k)) { submissionPairs(v, names, out, depth + 1); continue; }
      if (v && typeof v === "object" && !Array.isArray(v)) continue; // tracking blobs (eventData, attribution...)
      const a = clean(valueText(v), 600);
      if (a) out.push({ key: k, q: names.get(k) || humanise(k), a });
    }
  }
  return out;
}

// Address and form answers. Answers come from the contact's custom fields
// and from their most recent form submission (our clients' leads mostly come
// in through Facebook lead forms or GHL forms, which keep the answers on the
// submission).
async function contactDetails(id: string, token: string, fieldNames: () => Promise<Map<string, string>>, locationId: string) {
  const body = await ghl(`/contacts/${encodeURIComponent(id)}`, token);
  const c = body?.contact || body || {};
  const names = await fieldNames();
  const answers: { q: string; a: string }[] = (c.customFields || c.customField || [])
    .map((f: any) => ({ q: clean(names.get(f.id) || f.name || f.fieldKey || "", 120), a: clean(valueText(f.value ?? f.fieldValue), 600) }))
    .filter((x: any) => x.q && x.a);
  const place: Record<string, string> = { street: clean(c.address1, 200), city: clean(c.city, 80), suburb: "", postal: clean(c.postalCode, 20), state: clean(c.state, 60) };
  let formName = "", adInfo: Record<string, string> = adInfoFrom(c.attributionSource, c.lastAttributionSource);
  try {
    const subs = await ghl(`/forms/submissions?locationId=${encodeURIComponent(locationId)}&q=${encodeURIComponent(c.email || id)}&limit=10`, token);
    const mine = (subs?.submissions || []).filter((x: any) => !x.contactId || x.contactId === id)
      .sort((x: any, y: any) => String(y.createdAt || "").localeCompare(String(x.createdAt || "")))[0];
    const others = mine?.others || {};
    formName = clean(others.facebookFormName || mine?.name || "", 120);
    adInfo = { ...adInfoFrom(others.attributionSource, others.lastAttributionSource, others.facebookLeadSubmissionDetails), ...adInfo };
    for (const { key, q, a } of submissionPairs(others, names)) {
      const k = keyOf(key);
      if (ADDRESS_KEYS[k]) { if (!place[ADDRESS_KEYS[k]]) place[ADDRESS_KEYS[k]] = a; continue; }
      if (SUBMISSION_NOISE.test(k) || /^facebook_?form_?name$/.test(k)) continue;
      const label = clean(q, 120);
      // "What area is the property in?" and the like: that's where they are.
      if (LOCATION_QUESTION.test(k) && !place.suburb) place.suburb = a;
      if (label && !answers.some((x) => x.q.toLowerCase() === label.toLowerCase())) answers.push({ q: label, a: tidyAnswer(a) });
    }
  } catch { /* no Forms access on this key: custom fields only */ }
  const town = place.suburb || place.city;
  const city = clean([town, place.suburb && place.city !== place.suburb ? place.city : "", place.state].filter(Boolean).join(", "), 120);
  const address = clean([place.street, town, place.postal].filter(Boolean).join(", "), 240);
  if (formName) adInfo.form = formName;
  return { contact: c, answers, address, city, formName, adInfo };
}

// Leads read before form submissions were looked at get one more read.
// Leads read before Facebook form answers were understood get read again.
// Leads read before we looked for which ad they came from get read again -
// but not twice within half an hour, so every lead gets its turn.
const DETAILS_FROM_SUBMISSIONS = "2026-10-26T08:30:00Z";
// A lead read straight after it came in can beat its form submission into GHL,
// so a fresh lead with no answers yet is read again (every 10 minutes, for a day).
const needsDetails = (r: any) => !r.details_at
  || (r.details_at < DETAILS_FROM_SUBMISSIONS && Date.now() - new Date(r.details_at).getTime() > 30 * 60e3)
  || (!(Array.isArray(r.answers) && r.answers.length) && r.lead_created_at && Date.now() - new Date(r.lead_created_at).getTime() < 86400e3 && Date.now() - new Date(r.details_at).getTime() > 10 * 60e3);

// What the client's key is allowed to read. Leads only come in with their
// form answers when it can read contacts and forms; custom fields and
// calendars are for bookings. Anything GHL refuses (401/403) counts as no.
export async function keyAccess(loc: string, token: string, contacts: boolean) {
  const can = async (path: string, version?: string) => {
    try { await ghl(path, token, {}, version); return true; }
    catch (e) { return !(e instanceof GhlError && (e.status === 401 || e.status === 403)); }
  };
  const l = encodeURIComponent(loc);
  const [forms, custom_fields, calendars] = await Promise.all([
    can(`/forms/?locationId=${l}&limit=1`),
    can(`/locations/${l}/customFields`),
    can(`/calendars/?locationId=${l}`, "2021-04-15"),
  ]);
  return { contacts, forms, custom_fields, calendars, checked_at: new Date().toISOString() };
}

async function syncClient(admin: any, conn: any, client: any, deadline: number) {
  const loc = conn.location_id, token = conn.token;
  const allOpps = await allOpportunities(loc, token);
  const contacts = await recentContacts(loc, token);
  let names: Map<string, string> | null = null;
  const fieldNames = async () => {
    if (names) return names;
    names = new Map();
    try {
      const body = await ghl(`/locations/${encodeURIComponent(loc)}/customFields`, token);
      for (const f of body?.customFields || []) names.set(f.id, f.name || f.fieldKey || "");
    } catch { /* answers just show the field's own key */ }
    return names;
  };
  const stageName = new Map<string, string>();
  let stages: any = null;
  try {
    const pipes = (await ghl(`/opportunities/pipelines?locationId=${encodeURIComponent(loc)}`, token))?.pipelines || [];
    for (const p of pipes) for (const s of p.stages || []) stageName.set(s.id, s.name || "");
    const { data: map } = await admin.from("lead_stage_map").select("*").eq("client_id", client.id).maybeSingle();
    stages = stageCheck(pipes, map);
  } catch { /* names are a nice-to-have */ }
  const inQueueStage = (o: any) => QUEUE_STAGE.test(stageName.get(o.pipelineStageId) || "");
  const closed = (o: any) => /^(won|lost|abandoned)$/i.test(String(o.status || ""));
  // New in the last few days, or sitting in Rep to contact / Stuck at any age.
  const windowStart = Date.now() - WINDOW_MS;
  const opps = allOpps.filter((o: any) => !closed(o) && (createdAt(o) >= windowStart || inQueueStage(o)));

  const { data: recent } = await admin.from("client_leads").select("id, external_lead_id, ghl_contact_id, ghl_opp_id, phone, email, details_at, answers, address, city, follow_status, status, lead_created_at, ghl_status, ghl_value")
    .eq("client_id", client.id).limit(20000);

  // Keep the queue in step with their pipeline: refresh each open lead's
  // stage, drop leads the client has already moved on from Rep to contact /
  // Stuck themselves, and bring older untouched leads back if they're
  // sitting in those stages. Leads Carmen has finished stay finished.
  const rowByExt = new Map((recent || []).map((r: any) => [r.external_lead_id, r]));
  for (const o of allOpps) {
    const r: any = rowByExt.get("ghl:" + o.id);
    if (!r) continue;
    const stage = stageName.get(o.pipelineStageId) || "";
    const patch: any = {};
    if (OPEN_FOLLOW.has(r.follow_status) && stage && stage !== r.status) patch.status = clean(stage, 100);
    if (OPEN_FOLLOW.has(r.follow_status) && QUEUE_STAGE.test(r.status || "") && (closed(o) || (stage && !QUEUE_STAGE.test(stage)))) { patch.follow_status = "in_ghl"; patch.next_attempt_at = null; }
    if ((r.follow_status === "old" || r.follow_status === "in_ghl") && !closed(o) && inQueueStage(o)) { patch.follow_status = "new"; patch.status = clean(stage, 100); }
    Object.assign(patch, wonPatch(o, r));
    if (Object.keys(patch).length) { await admin.from("client_leads").update(patch).eq("id", r.id); Object.assign(r, patch); }
  }
  // Jobs won in their GoHighLevel that never came in as a lead (closed before
  // the sync saw them, or older): add them so the client's pipeline shows the
  // job and its value. They come in as in_ghl, so they never reach the call
  // queue; one already in under the same contact, phone or email is marked won instead.
  let wonAdded = 0;
  {
    const seen = new Set((recent || []).map((r: any) => r.external_lead_id));
    const byCid = new Map((recent || []).filter((r: any) => r.ghl_contact_id).map((r: any) => [r.ghl_contact_id, r]));
    const byPhone = new Map((recent || []).filter((r: any) => digits(r.phone).length >= 8).map((r: any) => [digits(r.phone), r]));
    const byEmail = new Map((recent || []).filter((r: any) => r.email).map((r: any) => [String(r.email).toLowerCase(), r]));
    const add: any[] = [];
    for (const o of allOpps) {
      if (String(o.status || "").toLowerCase() !== "won" || seen.has("ghl:" + o.id)) continue;
      const c = o.contact || {}, cid = o.contactId || c.id || "";
      const phone = clean(c.phone, 40), email = clean(c.email, 200).toLowerCase();
      const same: any = (cid && byCid.get(cid)) || (digits(phone).length >= 8 && byPhone.get(digits(phone))) || (email && byEmail.get(email));
      if (same) {
        const patch = wonPatch(o, same);
        if (Object.keys(patch).length) { await admin.from("client_leads").update(patch).eq("id", same.id); Object.assign(same, patch); }
        continue;
      }
      seen.add("ghl:" + o.id);
      add.push({
        client_id: client.id, external_lead_id: "ghl:" + o.id, source: "ghl", ghl_contact_id: cid || null,
        name: nameOf(c, { name: o.name }), phone, email, status: clean(stageName.get(o.pipelineStageId) || "Won", 100),
        form_name: clean(o.source || c.source || "GoHighLevel", 120), answers: [], ad_info: {}, details_at: new Date().toISOString(),
        lead_created_at: new Date(createdAt(o) || Date.now()).toISOString(), follow_status: "in_ghl", ...wonPatch(o, {}),
      });
    }
    for (let i = 0; i < add.length; i += 200) {
      const { error } = await admin.from("client_leads").insert(add.slice(i, i + 200));
      if (error) throw new Error(error.message);
    }
    wonAdded = add.length;
  }
  const byExt = new Map((recent || []).map((r: any) => [r.external_lead_id, r]));
  const byContact = new Map((recent || []).filter((r: any) => r.ghl_contact_id).map((r: any) => [r.ghl_contact_id, r]));
  const phones = new Set((recent || []).flatMap((r: any) => [digits(r.phone), digits(r.phone).slice(-9)]).filter((p: string) => p.length >= 8));
  const emails = new Set((recent || []).map((r: any) => String(r.email || "").toLowerCase()).filter(Boolean));

  // One candidate per person: their opportunity if they have one, else the contact.
  const candidates: any[] = [];
  const seenContacts = new Set<string>();
  for (const o of opps) {
    const c = o.contact || {};
    const cid = o.contactId || c.id || "";
    if (cid) seenContacts.add(cid);
    candidates.push({ ext: "ghl:" + o.id, cid, c, status: stageName.get(o.pipelineStageId) || o.status, form: o.source || c.source, at: o.createdAt || o.dateAdded, oppName: o.name });
  }
  for (const c of contacts || []) {
    if (seenContacts.has(c.id) || !looksLikeLead(c)) continue;
    candidates.push({ ext: "ghlc:" + c.id, cid: c.id, c, status: "", form: c.source, at: c.dateAdded || c.createdAt });
  }

  let added = 0, reads = 0, lastLead: string | null = null;
  const rows: any[] = [], addedNow = new Set<string>();
  for (const x of candidates) {
    if (x.cid && addedNow.has(x.cid)) continue;
    const existing = byExt.get(x.ext) || (x.cid && byContact.get(x.cid));
    // Already in: just fill in its details if it hasn't got them yet.
    if (existing) {
      if (needsDetails(existing) && x.cid && reads < MAX_DETAIL_READS && Date.now() < deadline) {
        reads++;
        try {
          const d = await contactDetails(x.cid, token, fieldNames, loc);
          await admin.from("client_leads").update({ ghl_contact_id: x.cid, address: d.address || existing.address || null, city: d.city || existing.city || null, answers: d.answers, details_at: new Date().toISOString(), ad_info: d.adInfo || {}, ...(d.formName ? { form_name: d.formName } : {}) }).eq("id", existing.id);
        } catch { /* try again next run */ }
      }
      continue;
    }
    let c = x.c, d: any = null;
    if (x.cid && reads < MAX_DETAIL_READS && Date.now() < deadline) {
      reads++;
      try { d = await contactDetails(x.cid, token, fieldNames, loc); c = { ...c, ...d.contact }; } catch { d = null; }
    }
    const phone = clean(c.phone, 40), email = clean(c.email, 200).toLowerCase();
    if ((digits(phone).length >= 8 && (phones.has(digits(phone)) || phones.has(digits(phone).slice(-9)))) || (email && emails.has(email))) {
      // Already in straight from Meta (sync-meta-leads): link it to this GHL
      // opportunity so stage moves still mirror, instead of adding it twice.
      const l9 = digits(phone).slice(-9);
      const m: any = (recent || []).find((r: any) => String(r.external_lead_id || "").startsWith("meta:") && !r.ghl_contact_id
        && ((l9.length === 9 && digits(r.phone).slice(-9) === l9) || (email && String(r.email || "").toLowerCase() === email)));
      if (m && x.cid) {
        const patch = { ghl_contact_id: x.cid, ghl_opp_id: x.ext.startsWith("ghl:") ? x.ext.slice(4) : null };
        await admin.from("client_leads").update(patch).eq("id", m.id); Object.assign(m, patch);
      }
      continue;
    }
    if (!phone && !email) continue; // nothing to call
    if (digits(phone).length >= 8) phones.add(digits(phone));
    if (email) emails.add(email);
    if (x.cid) addedNow.add(x.cid);
    const at = new Date(x.at || Date.now()).toISOString();
    if (!lastLead || at > lastLead) lastLead = at;
    rows.push({
      client_id: client.id, external_lead_id: x.ext, source: "ghl", ghl_contact_id: x.cid || null,
      name: nameOf(c, { name: x.oppName }), phone, email,
      status: clean(x.status, 100), form_name: clean(d?.formName || x.form || "GoHighLevel", 120),
      address: d?.address || null, city: d?.city || null, answers: d?.answers || [], ad_info: d?.adInfo || {}, details_at: d ? new Date().toISOString() : null,
      lead_created_at: at, follow_status: "new",
    });
  }
  if (rows.length) {
    const { error } = await admin.from("client_leads").insert(rows);
    if (error) throw new Error(error.message);
    added = rows.length;
  }
  const access = await keyAccess(loc, token, contacts !== null).catch(() => null);
  return { added, wonAdded, contactsAccess: contacts !== null, lastLead, stages, access };
}

const MIRROR_TO_GHL = false;
async function syncAll(admin: any) {
  const deadline = Date.now() + RUN_BUDGET_MS;
  const [{ data: conns }, { data: clients }, { data: statuses }, { data: direct }] = await Promise.all([
    admin.from("client_ghl").select("client_id, location_id, token"),
    admin.from("clients").select("id, name, stage"),
    admin.from("lead_sync_status").select("client_id, last_ok_at, leads_added, last_lead_at"),
    admin.from("client_meta_pages").select("client_id").eq("can_read", true),
  ]);
  // Taking GHL out (Rocky, 25 Nov 2026): clients whose leads come straight from
  // their Facebook Page (sync-meta-leads) aren't read from GHL at all any more.
  // GHL is only a fallback for clients whose Page we can't read yet.
  const viaMeta = new Set((direct || []).map((r: any) => r.client_id));
  const byId = new Map((clients || []).map((c: any) => [c.id, c]));
  const prevOf = new Map((statuses || []).map((r: any) => [r.client_id, r]));
  const todo = (conns || []).filter((cn: any) => {
    const c: any = byId.get(cn.client_id);
    return c && !["churned", "archived"].includes(String(c.stage || "")) && !viaMeta.has(cn.client_id);
  });
  // Every connected client shows as connected straight away, even before its
  // first full check finishes.
  const started = new Date().toISOString();
  const fresh = todo.filter((cn: any) => !prevOf.has(cn.client_id)).map((cn: any) => ({ client_id: cn.client_id, last_sync_at: started }));
  if (fresh.length) await admin.from("lead_sync_status").upsert(fresh);
  // Whoever waited longest goes first, so one slow client can't keep the rest waiting run after run.
  todo.sort((x: any, y: any) => String((prevOf.get(x.client_id) as any)?.last_ok_at || "").localeCompare(String((prevOf.get(y.client_id) as any)?.last_ok_at || "")));

  let added = 0, failed = 0, checked = 0, noContacts = 0, skipped = 0;
  let pushed = 0;
  // Mirroring the app into clients' GHL is switched off (25 Nov 2026).
  if (MIRROR_TO_GHL) try { pushed = await pushPending(admin, Date.now() + 25e3); } catch (e) { console.warn("sync-ghl-leads: portal pushes failed:", String((e as any)?.message || e).slice(0, 120)); }
  const one = async (conn: any) => {
    const client: any = byId.get(conn.client_id), prev: any = prevOf.get(conn.client_id);
    const now = new Date().toISOString();
    try {
      const r = await syncClient(admin, conn, client, deadline);
      checked++; added += r.added;
      if (!r.contactsAccess) noContacts++;
      await admin.from("lead_sync_status").upsert({
        client_id: client.id, last_sync_at: now, last_ok_at: new Date().toISOString(), error: null, contacts_access: r.contactsAccess,
        ...(r.stages ? { stages: r.stages } : {}),
        ...(r.access ? { access: r.access } : {}),
        leads_added: (prev?.leads_added || 0) + r.added, last_lead_at: r.lastLead && (!prev?.last_lead_at || r.lastLead > prev.last_lead_at) ? r.lastLead : prev?.last_lead_at || null,
      });
    } catch (e) {
      checked++; failed++;
      const msg = String((e as any)?.message || e).slice(0, 200);
      console.warn("sync-ghl-leads: a client failed:", msg.slice(0, 120));
      await admin.from("lead_sync_status").upsert({ client_id: client.id, last_sync_at: now, error: msg });
    }
  };
  for (let i = 0; i < todo.length; i += PARALLEL) {
    if (Date.now() > deadline) { skipped = todo.length - i; break; } // the rest go first next run
    await Promise.all(todo.slice(i, i + PARALLEL).map(one));
  }
  return { connected: todo.length, checked, added, failed, skipped, no_contacts_access: noContacts, portal_pushes: pushed };
}

// ───────── GoHighLevel history into each client's app (Rocky, 11 Dec 2026) ─────────
// Cron secret + { action: "import_history", dry, offset, old_open }: for every connected
// client (not churned / archived / test), every GHL opportunity that has moved
// past new goes into their app (planImport in history.ts says how - quietly,
// nothing is texted or emailed). dry: work it out and count, change nothing.
// One client at a time from offset; next_offset says where to carry on.
// The report has client names and counts only (the workflow encrypts it).
async function allRows(admin: any, clientId: string) {
  const out: any[] = [];
  for (let from = 0; from < 50000; from += 1000) {
    const { data, error } = await admin.from("client_leads")
      .select("id, external_lead_id, ghl_contact_id, ghl_opp_id, phone, email, lead_created_at, created_at, client_stage, client_stage_at, client_log, follow_status, status, ghl_status, ghl_closed_at")
      .eq("client_id", clientId).order("created_at").range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if ((data || []).length < 1000) break;
  }
  return out;
}
async function importHistory(admin: any, dry: boolean, offset: number, keepOldOpen = false) {
  const deadline = Date.now() + RUN_BUDGET_MS;
  const [{ data: conns }, { data: clients }] = await Promise.all([
    admin.from("client_ghl").select("client_id, location_id, token"),
    admin.from("clients").select("id, name, stage, is_test"),
  ]);
  const byId = new Map((clients || []).map((c: any) => [c.id, c]));
  const todo = (conns || []).filter((cn: any) => {
    const c: any = byId.get(cn.client_id);
    return c && !c.is_test && !["churned", "archived"].includes(String(c.stage || "")) && cn.location_id && cn.token;
  }).sort((a: any, b: any) => String(a.client_id).localeCompare(String(b.client_id)));
  const report: any[] = [];
  let next: number | null = null;
  for (let i = Math.max(0, offset); i < todo.length; i++) {
    if (i > offset && Date.now() > deadline - 40e3) { next = i; break; }
    const conn: any = todo[i], client: any = byId.get(conn.client_id);
    const row: any = { client: client.name };
    try {
      const opps = await allOpportunities(conn.location_id, conn.token);
      const stageName = new Map<string, string>();
      const pipes = (await ghl(`/opportunities/pipelines?locationId=${encodeURIComponent(conn.location_id)}`, conn.token))?.pipelines || [];
      for (const p of pipes) for (const st of p.stages || []) stageName.set(st.id, st.name || "");
      const plan = planImport(client.id, opps, stageName, await allRows(admin, client.id), new Date().toISOString(), { keepOldOpen });
      Object.assign(row, plan.counts, { unknown_names: plan.unknown_names, stage_names: [...new Set(stageName.values())].slice(0, 40) });
      if (!dry) {
        let updated = 0, inserted = 0, failed = 0;
        const errs = new Set<string>();
        for (let j = 0; j < plan.updates.length; j += 8) {
          await Promise.all(plan.updates.slice(j, j + 8).map(async (u) => {
            const { error } = await admin.from("client_leads").update(u.patch).eq("id", u.id);
            if (error) { failed++; errs.add(error.message.slice(0, 120)); } else updated++;
          }));
        }
        for (let j = 0; j < plan.inserts.length; j += 200) {
          const chunk = plan.inserts.slice(j, j + 200);
          const { error } = await admin.from("client_leads").insert(chunk);
          if (error) { failed += chunk.length; errs.add(error.message.slice(0, 120)); } else inserted += chunk.length;
        }
        Object.assign(row, { updated, inserted, failed, errors: [...errs] });
      }
    } catch (e) {
      row.error = String((e as any)?.message || e).slice(0, 200);
    }
    report.push(row);
  }
  const sum = (k: string) => report.reduce((n, r) => n + (Number(r[k]) || 0), 0);
  const stages = (k: string) => report.reduce((m: any, r) => { for (const [st, n] of Object.entries(r[k] || {})) m[st] = (m[st] || 0) + Number(n); return m; }, {});
  console.log(`ghl import (${dry ? "dry run" : "for real"}): ${report.length} clients, ${sum("updated")} updated, ${sum("inserted")} added, ${sum("failed")} failed`);
  return {
    dry, clients: todo.length, offset, next_offset: next,
    totals: { opportunities: sum("opportunities"), update: stages("update"), insert: stages("insert"), left_new: sum("left_new"), unknown_stage: sum("unknown_stage"),
      kept_picked: sum("kept_picked"), kept_ahead: sum("kept_ahead"), same: sum("same"), no_contact: sum("no_contact"),
      updated: sum("updated"), inserted: sum("inserted"), failed: sum("failed"), errors: report.filter((r) => r.error).length },
    report,
  };
}

// Where a client's lead details live in GHL, by shape only - counts and
// yes/no, never names or answers - for the workflow's sync check.
async function inspect(admin: any) {
  const { data: conns } = await admin.from("client_ghl").select("client_id, location_id, token");
  const out: any[] = [];
  let n = 0;
  for (const conn of conns || []) {
    n++;
    const { data: leads } = await admin.from("client_leads").select("external_lead_id, ghl_contact_id, details_at")
      .eq("client_id", conn.client_id).like("external_lead_id", "ghl%").order("created_at", { ascending: false }).limit(2);
    const samples: any[] = [];
    for (const l of leads || []) {
      const s: any = { details_at: Boolean(l.details_at) };
      const oppId = String(l.external_lead_id).startsWith("ghl:") ? String(l.external_lead_id).slice(4) : null;
      let cid = l.ghl_contact_id;
      if (oppId) {
        try {
          const o = (await ghl(`/opportunities/${encodeURIComponent(oppId)}`, conn.token))?.opportunity || {};
          cid = cid || o.contactId;
          const cf = o.customFields || [];
          s.opp = { keys: Object.keys(o).sort(), custom_fields: cf.length, custom_filled: cf.filter((f: any) => valueText(f.fieldValue ?? f.value ?? f.fieldValueString ?? f.fieldValueArray)).length, has_notes: Boolean(o.notes) };
        } catch (e) { s.opp = { error: (e as any)?.status || String(e).slice(0, 60) }; }
      }
      if (cid) {
        try {
          const c = (await ghl(`/contacts/${encodeURIComponent(cid)}`, conn.token))?.contact || {};
          const cf = c.customFields || [];
          s.attribution_keys = { first: Object.keys(c.attributionSource || {}), last: Object.keys(c.lastAttributionSource || {}) };
          s.contact = { keys: Object.keys(c).sort(), custom_fields: cf.length, custom_filled: cf.filter((f: any) => valueText(f.value)).length, address1: Boolean(c.address1), city: Boolean(c.city), postal: Boolean(c.postalCode), tags: (c.tags || []).length, attribution: Boolean(c.attributionSource) };
        } catch (e) { s.contact = { error: (e as any)?.status || String(e).slice(0, 60) }; }
        try {
          const notes = (await ghl(`/contacts/${encodeURIComponent(cid)}/notes`, conn.token))?.notes || [];
          s.notes = { count: notes.length, longest: Math.max(0, ...notes.map((x: any) => String(x.body || "").length)) };
        } catch (e) { s.notes = { error: (e as any)?.status || String(e).slice(0, 60) }; }
        try {
          const subs = await ghl(`/forms/submissions?locationId=${encodeURIComponent(conn.location_id)}&q=${encodeURIComponent(cid)}&limit=5`, conn.token);
          const first = (subs?.submissions || [])[0], o = first?.others || {};
          const shape = (v: any) => Array.isArray(v) ? { array: v.length, item_keys: v[0] && typeof v[0] === "object" ? Object.keys(v[0]) : typeof v[0] } : v && typeof v === "object" ? { object_keys: Object.keys(v).slice(0, 20) } : typeof v;
          const names = new Map<string, string>();
          s.form_submissions = { count: (subs?.submissions || []).length, fb_details: shape(o.facebookLeadSubmissionDetails), custom_fields: shape(o.customFields),
            questions: submissionPairs(o, names).map((p) => keyOf(p.key)).filter((k) => !SUBMISSION_NOISE.test(k)).map((k) => k.slice(0, 50)) };
        } catch (e) { s.form_submissions = { error: (e as any)?.status || String(e).slice(0, 60) }; }
      }
      samples.push(s);
    }
    // What booking needs: their calendars (type, team size) and whether they
    // have address / scope of work fields. Shapes only.
    const booking: any = {};
    try {
      const cals = (await ghl(`/calendars/?locationId=${encodeURIComponent(conn.location_id)}`, conn.token, {}, CAL_VERSION))?.calendars || [];
      booking.calendars = cals.map((c: any) => ({ type: c.calendarType || null, team: (c.teamMembers || []).length, active: c.isActive !== false, slot: c.slotDuration || null, unit: c.slotDurationUnit || null }));
    } catch (e) { booking.calendars = { error: (e as any)?.status || String(e).slice(0, 60) }; }
    try {
      const fields = (await ghl(`/locations/${encodeURIComponent(conn.location_id)}/customFields?model=all`, conn.token))?.customFields || [];
      const pick = (re: RegExp) => fields.filter((f: any) => re.test(f.name || "")).map((f: any) => ({ type: f.dataType || null, model: f.model || null }));
      booking.fields = { total: fields.length, address: pick(ADDRESS_FIELD), scope: pick(SCOPE_FIELD) };
    } catch (e) { booking.fields = { error: (e as any)?.status || String(e).slice(0, 60) }; }
    const { data: tried } = await admin.from("client_leads").select("ghl_sync").eq("client_id", conn.client_id).in("follow_status", ["booked", "site_visit", "consult_call"]).not("ghl_sync", "is", null).limit(20);
    booking.bookings_tried = (tried || []).map((r: any) => ({ appointment: Boolean(r.ghl_sync?.appointment), moved: Boolean(r.ghl_sync?.moved), errors: (r.ghl_sync?.errors || []).map((x: string) => String(x).slice(0, 160)) }));
    out.push({ client: n, samples, booking });
  }
  return out;
}

// ───────── Call outcomes back into GoHighLevel ─────────
// What each of Carmen's outcomes does in the client's GHL:
//   site_visit / consult_call  -> move to that stage, book it in their calendar
//     (as the calendar's team member), and fill the address / Scope of Work fields
//   not_interested / disqualified / wrong_number -> move to Disqualified
//   call_back (call back later) and no_answer -> move to Stuck, so Rep to
//     contact only holds leads nobody has rung yet
//   unreachable (no answer on the 6th and last call) -> move to Disqualified
// The stage and calendar come from lead_stage_map when set for that client,
// otherwise the best match by name. Every move also leaves a note on the contact.
const CAL_VERSION = "2021-04-15";
const OUTCOME_STAGE: Record<string, "site_visit" | "consult" | "disqualified" | "no_answer" | "stuck"> = {
  site_visit: "site_visit", consult_call: "consult", not_interested: "disqualified", disqualified: "disqualified", wrong_number: "disqualified", no_answer: "stuck", unreachable: "disqualified", call_back: "stuck",
};
const STAGE_MATCH: Record<string, RegExp[]> = {
  site_visit: [/site\s*visit.*(booked|arranged|scheduled|confirmed)/i, /(booked|arranged|scheduled).*site\s*visit/i, /site\s*visit/i, /quote\s*(visit|booked|appointment)/i, /measure|appointment\s*booked/i],
  consult: [/consult.*(booked|scheduled|confirmed)/i, /consult/i, /(phone|discovery|zoom|video)\s*call/i, /call\s*booked/i],
  disqualified: [/disqual/i, /not\s*a\s*fit|unqualified|junk|spam/i],
  no_answer: [/no\s*answer/i, /unreach|no\s*response|unresponsive|not\s*answering|no\s*contact/i, /stuck/i],
  stuck: [/\bstuck\b/i, /call\s*back/i, /follow[\s-]*up/i],
};
const CAL_MATCH: Record<string, RegExp[]> = {
  site_visit: [/site|visit|quote|measure|onsite|on-site|inspection/i],
  consult: [/consult|call|phone|discovery|zoom|video/i],
};
// Does this client's GoHighLevel have every stage the calling flow uses?
// found = the stage each one goes to (their pick under Stages, else the best
// name match, first pipeline first); missing = ones with nowhere to go.
const FLOW_KINDS = ["rep_to_contact", "site_visit", "consult", "disqualified", "stuck"];
function stageCheck(pipes: any[], map: any) {
  const all = pipes.flatMap((p: any) => (p.stages || []).map((st: any) => ({ id: st.id, name: st.name || "" })));
  const main = (pipes[0]?.stages || []).map((st: any) => ({ id: st.id, name: st.name || "" }));
  const found: Record<string, string> = {}, missing: string[] = [];
  for (const k of FLOW_KINDS) {
    const picked = map?.[k + "_stage"] && all.find((st: any) => st.id === map[k + "_stage"]);
    const hit = k === "rep_to_contact" ? all.find((st: any) => /rep\s*to\s*contact/i.test(st.name))
      : picked || bestStage(main, k) || bestStage(all, k);
    if (hit) found[k] = hit.name; else missing.push(k);
  }
  return { found, missing, pipelines: pipes.length, checked_at: new Date().toISOString() };
}
function bestStage(stages: any[], kind: string) {
  for (const re of STAGE_MATCH[kind] || []) { const hit = stages.find((st: any) => re.test(st.name || "") && !/to\s*be\s*booked|not\s*booked/i.test(st.name || "")); if (hit) return hit; }
  return null;
}
function bestCalendar(cals: any[], kind: string) {
  for (const re of CAL_MATCH[kind] || []) { const hit = cals.find((c: any) => re.test(c.name || "")); if (hit) return hit; }
  return cals.length === 1 ? cals[0] : null;
}

// The pipelines and calendars of a client's GHL, with what we'd match to
// each outcome - for the Results page's "Stages" picker.
async function clientSetup(admin: any, clientId: string) {
  const { data: conn } = await admin.from("client_ghl").select("location_id, token").eq("client_id", clientId).maybeSingle();
  if (!conn) return { error: "This client isn't connected to GoHighLevel yet." };
  const pipes = (await ghl(`/opportunities/pipelines?locationId=${encodeURIComponent(conn.location_id)}`, conn.token))?.pipelines || [];
  let calendars: any[] = [], calendarError = null;
  try { calendars = (await ghl(`/calendars/?locationId=${encodeURIComponent(conn.location_id)}`, conn.token, {}, CAL_VERSION))?.calendars || []; }
  catch (e) { calendarError = (e as any)?.status === 401 || (e as any)?.status === 403 ? "The key can't see calendars - tick View Calendars and Edit Calendar Events on it." : String((e as any)?.message || e); }
  const { data: map } = await admin.from("lead_stage_map").select("*").eq("client_id", clientId).maybeSingle();
  const allStages = pipes.flatMap((p: any) => (p.stages || []).map((st: any) => ({ id: st.id, name: st.name, pipeline: p.name, pipeline_id: p.id })));
  const main = pipes[0]?.stages || [];
  const suggest: any = {};
  for (const k of ["site_visit", "consult", "disqualified", "no_answer", "stuck"]) suggest[k + "_stage"] = bestStage(main, k)?.id || bestStage(allStages, k)?.id || null;
  for (const k of ["site_visit", "consult"]) suggest[k + "_calendar"] = bestCalendar(calendars, k)?.id || null;
  return { stages: allStages, calendars: calendars.map((c: any) => ({ id: c.id, name: c.name })), calendar_error: calendarError, map: map || {}, suggest };
}

// A read-only run-through of every outcome button for each connected client:
// which pipeline and stage each one would move the lead to, which calendar a
// booking goes in (and whether GHL will take it there), where the address and
// scope go, plus what really happened on the last calls. Changes nothing in GHL.
// Uses exactly the same choices as applyOutcome.
async function checkOutcomes(admin: any, onlyClient: string | null = null) {
  let q = admin.from("client_ghl").select("client_id, location_id, token");
  if (onlyClient) q = q.eq("client_id", onlyClient);
  const { data: conns } = await q;
  const out: any[] = [];
  for (const conn of conns || []) {
    const { data: client } = await admin.from("clients").select("id, name, stage, lead_visit_is_consult, lead_site_visits_only").eq("id", conn.client_id).maybeSingle();
    const { data: map } = await admin.from("lead_stage_map").select("*").eq("client_id", conn.client_id).maybeSingle();
    const { data: sync } = await admin.from("lead_sync_status").select("stages, access, error, last_ok_at").eq("client_id", conn.client_id).maybeSingle();
    const r: any = { client_id: conn.client_id, name: client?.name || "Unknown client", client_stage: client?.stage || null, visit_is_consult: !!client?.lead_visit_is_consult, access: sync?.access || null, sync_error: sync?.error || null, problems: [] as string[], outcomes: {} as any };
    const loc = conn.location_id, token = conn.token;
    let pipes: any[] = [];
    try { pipes = (await ghl(`/opportunities/pipelines?locationId=${encodeURIComponent(loc)}`, token))?.pipelines || []; }
    catch (e) { r.problems.push("Can't read their pipelines: " + String((e as any)?.message || e).slice(0, 120)); out.push(r); continue; }
    r.pipelines = pipes.map((p: any) => ({ name: p.name, stages: (p.stages || []).map((st: any) => st.name) }));
    // The pipelines their recent leads actually sit in - applyOutcome only looks
    // for the stage inside the lead's own pipeline.
    const { data: recent } = await admin.from("client_leads").select("external_lead_id").eq("client_id", conn.client_id).like("external_lead_id", "ghl:%").order("created_at", { ascending: false }).limit(3);
    const leadPipes = new Set<string>();
    for (const l of recent || []) {
      try { const o = (await ghl(`/opportunities/${encodeURIComponent(String(l.external_lead_id).slice(4))}`, token))?.opportunity; if (o?.pipelineId) leadPipes.add(o.pipelineId); } catch { /* deleted in GHL */ }
    }
    const usePipes = leadPipes.size ? pipes.filter((p: any) => leadPipes.has(p.id)) : pipes.slice(0, 1);
    r.lead_pipelines = usePipes.map((p: any) => p.name);
    const all = pipes.flatMap((p: any) => (p.stages || []).map((st: any) => ({ ...st, pipeline_id: p.id, pipeline: p.name })));
    let cals: any[] = [], calErr = "";
    try { cals = (await ghl(`/calendars/?locationId=${encodeURIComponent(loc)}`, token, {}, CAL_VERSION))?.calendars || []; }
    catch (e) { calErr = (e as any)?.status === 401 || (e as any)?.status === 403 ? "The key can't see calendars (tick View Calendars and Edit Calendar Events)" : String((e as any)?.message || e).slice(0, 120); }
    let fields: any[] = [], fieldErr = "";
    try { fields = (await ghl(`/locations/${encodeURIComponent(loc)}/customFields?model=all`, token))?.customFields || []; }
    catch { fieldErr = "The key can't read custom fields (tick View Custom Fields)"; }
    const usable = (f: any) => !f.dataType || TEXT_TYPES.test(f.dataType);
    r.fields = fieldErr ? { error: fieldErr } : {
      address: fields.filter((f: any) => ADDRESS_FIELD.test(f.name || "") && !/e-?mail|web|ip\b/i.test(f.name || "") && !SCOPE_FIELD.test(f.name || "") && usable(f)).map((f: any) => f.name),
      scope: fields.filter((f: any) => SCOPE_FIELD.test(f.name || "") && usable(f)).map((f: any) => f.name),
    };
    for (const [outcome, kind] of Object.entries(OUTCOME_STAGE)) {
      const o: any = {};
      const picked = map?.[kind + "_stage"] && all.find((st: any) => st.id === map[kind + "_stage"]);
      const per = usePipes.map((p: any) => ({ p, st: picked || bestStage((p.stages || []).map((st: any) => ({ ...st, pipeline_id: p.id })), kind) }));
      const hit = per.find((x: any) => x.st);
      if (hit) { o.stage = hit.st.name; o.pipeline = picked ? picked.pipeline : hit.p.name; o.stage_how = picked ? "picked under Stages" : "matched by name"; }
      const gaps = per.filter((x: any) => !x.st).map((x: any) => x.p.name);
      if (!hit) o.problem = `No stage for this in their pipeline${usePipes.length > 1 ? "s" : ""} (${usePipes.map((p: any) => p.name).join(", ")}) - the lead won't move`;
      else if (gaps.length) o.problem = `Leads in ${gaps.join(", ")} have no stage for this and won't move`;
      if (kind === "site_visit" || kind === "consult") {
        if (calErr) o.calendar_problem = calErr;
        else {
          const cp = map?.[kind + "_calendar"];
          const cal = (cp && cals.find((c: any) => c.id === cp)) || bestCalendar(cals, kind);
          if (!cal) o.calendar_problem = cals.length ? `None of their ${cals.length} calendars matches - pick one under Stages, or nothing gets booked` : "They have no calendars - nothing gets booked";
          else {
            o.calendar = cal.name; o.calendar_how = cp && cal.id === cp ? "picked under Stages" : "matched by name";
            const mins = Number(cal.slotDuration) && /hour/i.test(String(cal.slotDurationUnit || "")) ? Number(cal.slotDuration) * 60 : Number(cal.slotDuration) || (kind === "consult" ? 30 : 60);
            o.minutes = mins;
            if (!calendarUser(cal)) o.calendar_problem = `"${cal.name}" has no team member, so GoHighLevel will refuse the booking`;
            else if (cal.isActive === false) o.calendar_problem = `"${cal.name}" is switched off in GoHighLevel`;
          }
        }
      }
      r.outcomes[outcome] = o;
      if (["disqualified", "wrong_number", "unreachable", "no_answer"].includes(outcome)) continue; // same stage as not_interested / call_back
      if (o.problem) r.problems.push(`${outcome}: ${o.problem}`);
      if (o.calendar_problem) r.problems.push(`${outcome} calendar: ${o.calendar_problem}`);
    }
    // Which buttons Carmen sees for this client (same rules as the call screen).
    r.consult_button = !!sync?.stages?.found?.consult && !r.visit_is_consult && !client?.lead_site_visits_only;
    if (r.consult_button && !r.outcomes.consult_call?.stage) r.problems.push("The Consultation call button shows, but their leads' pipeline has no consultation stage");
    if (!fieldErr && !r.fields.scope.length) r.notes_scope = "No Scope of Work field yet - the first booking adds one" + (sync?.access?.custom_fields === false ? ", but the key can't (tick Edit Custom Fields)" : "");
    const acc = sync?.access || {};
    for (const [k, why] of Object.entries({ contacts: "leads come in without names/answers and notes can't be added", forms: "leads come in without form answers", calendars: "bookings can't go in their calendar", custom_fields: "the address and scope can't be saved" })) {
      if (acc[k] === false) r.problems.push(`The key is missing ${k.replace("_", " ")} access - ${why}`);
    }
    // What really happened when outcomes were sent (most recent first).
    const { data: sent } = await admin.from("client_leads").select("follow_status, ghl_sync").eq("client_id", conn.client_id).not("ghl_sync->>outcome", "is", null).order("last_attempt_at", { ascending: false, nullsFirst: false }).limit(8);
    r.recent = (sent || []).map((x: any) => ({ outcome: x.ghl_sync?.outcome || x.follow_status, at: x.ghl_sync?.at || null, moved: !!x.ghl_sync?.moved, stage: x.ghl_sync?.stage || null, booked: !!x.ghl_sync?.appointment, calendar: x.ghl_sync?.calendar || null, fields: x.ghl_sync?.fields || [], errors: x.ghl_sync?.errors || [], skipped: x.ghl_sync?.skipped ? (x.ghl_sync?.reason || "skipped") : null }));
    out.push(r);
  }
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

// Who a booking goes to: the calendar's own team member (personal calendars
// have one; for team calendars the first, preferring the primary).
function calendarUser(cal: any) {
  const team = (cal?.teamMembers || []).filter((m: any) => m?.userId);
  return (team.find((m: any) => m.isPrimary) || team.sort((a: any, b: any) => (Number(b.priority) || 0) - (Number(a.priority) || 0))[0])?.userId || null;
}
const TEXT_TYPES = /^(TEXT|LARGE_TEXT|TEXTBOX_LIST)$/i;

// The job's address and scope of work into the client's GoHighLevel: the
// address on the contact's own Address field and any address custom field,
// the scope into their "Scope of work" custom field (made on the contact if
// they don't have one, which needs Edit Custom Fields on the key). Never the notes.
async function fillJobFields(loc: string, token: string, contactId: string | null, oppId: string | null, address: string, scope: string, result: any) {
  const filled: string[] = [];
  let fields: any[] = [];
  try { fields = (await ghl(`/locations/${encodeURIComponent(loc)}/customFields?model=all`, token))?.customFields || []; }
  catch (e) { result.errors.push("Couldn't read their custom fields - tick View Custom Fields on the key."); }
  const usable = (f: any) => !f.dataType || TEXT_TYPES.test(f.dataType);
  const scopeFields = scope ? fields.filter((f: any) => SCOPE_FIELD.test(f.name || "") && usable(f)) : [];
  const addrFields = address ? fields.filter((f: any) => ADDRESS_FIELD.test(f.name || "") && !/e-?mail|web|ip\b/i.test(f.name || "") && !SCOPE_FIELD.test(f.name || "") && usable(f)) : [];
  if (scope && !scopeFields.length) {
    try {
      const made = await ghl(`/locations/${encodeURIComponent(loc)}/customFields`, token, { method: "POST", body: JSON.stringify({ name: "Scope of Work", dataType: "LARGE_TEXT", model: "contact", placeholder: "What the job is" }) });
      const f = made?.customField || made;
      if (f?.id) scopeFields.push({ ...f, model: "contact" });
    } catch { result.errors.push(`They don't have a "Scope of Work" field in GoHighLevel and the key can't add one - add it in their GHL (Settings, Custom Fields) or tick Edit Custom Fields on the key.`); }
  }
  const onContact = [...addrFields.filter((f: any) => f.model !== "opportunity").map((f: any) => ({ id: f.id, field_value: address })), ...scopeFields.filter((f: any) => f.model !== "opportunity").map((f: any) => ({ id: f.id, field_value: scope }))];
  const onOpp = [...addrFields.filter((f: any) => f.model === "opportunity").map((f: any) => ({ id: f.id, field_value: address })), ...scopeFields.filter((f: any) => f.model === "opportunity").map((f: any) => ({ id: f.id, field_value: scope }))];
  if (contactId && (address || onContact.length)) {
    try {
      await ghl(`/contacts/${encodeURIComponent(contactId)}`, token, { method: "PUT", body: JSON.stringify({ ...(address ? { address1: address } : {}), ...(onContact.length ? { customFields: onContact } : {}) }) });
      if (address) filled.push("address");
      if (scopeFields.some((f: any) => f.model !== "opportunity")) filled.push("scope of work");
    } catch (e) { result.errors.push("Couldn't save the address and scope on the contact: " + String((e as any)?.message || e).slice(0, 140)); }
  }
  if (oppId && onOpp.length) {
    try {
      await ghl(`/opportunities/${encodeURIComponent(oppId)}`, token, { method: "PUT", body: JSON.stringify({ customFields: onOpp }) });
      if (!filled.includes("address") && addrFields.some((f: any) => f.model === "opportunity")) filled.push("address");
      if (!filled.includes("scope of work") && scopeFields.some((f: any) => f.model === "opportunity")) filled.push("scope of work");
    } catch (e) { result.errors.push("Couldn't save the scope on the opportunity: " + String((e as any)?.message || e).slice(0, 140)); }
  }
  if (filled.length) result.fields = filled;
}

async function applyOutcome(admin: any, leadId: string, outcome: string, when: string | null, note: string, job: { address?: string; scope?: string } = {}) {
  const kind = OUTCOME_STAGE[outcome];
  if (!kind) return { skipped: true };
  const { data: lead } = await admin.from("client_leads").select("id, client_id, name, external_lead_id, ghl_contact_id, attempts").eq("id", leadId).maybeSingle();
  if (!lead) return { error: "Lead not found." };
  const isGhl = String(lead.external_lead_id || "").startsWith("ghl");
  if (!isGhl && !lead.ghl_contact_id) return { skipped: true, reason: "This lead didn't come from GoHighLevel." };
  const { data: conn } = await admin.from("client_ghl").select("location_id, token").eq("client_id", lead.client_id).maybeSingle();
  if (!conn) return { error: "This client isn't connected to GoHighLevel." };
  const { data: map } = await admin.from("lead_stage_map").select("*").eq("client_id", lead.client_id).maybeSingle();
  // Some clients (BB Build) book consultation calls through their site visit
  // stage and calendar: same booking, but the note and title say what it is.
  const { data: clientRow } = await admin.from("clients").select("lead_visit_is_consult").eq("id", lead.client_id).maybeSingle();
  const visitIsConsult = kind === "site_visit" && !!clientRow?.lead_visit_is_consult;
  const result: any = { at: new Date().toISOString(), outcome, errors: [] as string[] };
  const loc = conn.location_id, token = conn.token;
  const oppId = String(lead.external_lead_id).startsWith("ghl:") ? String(lead.external_lead_id).slice(4) : null;
  let contactId = lead.ghl_contact_id || (String(lead.external_lead_id).startsWith("ghlc:") ? String(lead.external_lead_id).slice(5) : null);

  // Which stage: the client's pick, else the best match in the lead's own pipeline.
  try {
    const pipes = (await ghl(`/opportunities/pipelines?locationId=${encodeURIComponent(loc)}`, token))?.pipelines || [];
    let opp: any = null;
    if (oppId) { opp = (await ghl(`/opportunities/${encodeURIComponent(oppId)}`, token))?.opportunity || null; contactId = contactId || opp?.contactId; }
    const pipe = pipes.find((p: any) => p.id === opp?.pipelineId) || pipes[0];
    const picked = map?.[kind + "_stage"];
    const all = pipes.flatMap((p: any) => (p.stages || []).map((st: any) => ({ ...st, pipeline_id: p.id })));
    const stage = (picked && all.find((st: any) => st.id === picked)) || bestStage((pipe?.stages || []).map((st: any) => ({ ...st, pipeline_id: pipe.id })), kind);
    const KIND_NAME: Record<string, string> = { site_visit: "Site visit booked", consult: "Consultation call booked", disqualified: "Disqualified", no_answer: "No answer", stuck: "Stuck" };
    if (!stage) result.errors.push(`Couldn't find a "${KIND_NAME[kind]}" stage in their pipeline - pick one under Stages on the Results page.`);
    else if (opp) {
      await ghl(`/opportunities/${encodeURIComponent(opp.id)}`, token, { method: "PUT", body: JSON.stringify({ pipelineId: stage.pipeline_id, pipelineStageId: stage.id, status: "open" }) });
      result.stage = stage.name; result.moved = true;
    } else if (contactId) {
      const made = await ghl(`/opportunities/`, token, { method: "POST", body: JSON.stringify({ locationId: loc, pipelineId: stage.pipeline_id, pipelineStageId: stage.id, contactId, name: lead.name || "New lead", status: "open" }) });
      result.stage = stage.name; result.moved = true; result.created_opportunity = made?.opportunity?.id || true;
    }
  } catch (e) { result.errors.push("Couldn't move the stage: " + String((e as any)?.message || e).slice(0, 160)); }

  const address = String(job.address || "").trim().slice(0, 240), scope = String(job.scope || "").trim().slice(0, 2000);
  if (kind === "site_visit" || kind === "consult") await fillJobFields(loc, token, contactId, oppId || (typeof result.created_opportunity === "string" ? result.created_opportunity : null), address, scope, result);

  // Bookings go in their calendar too.
  if ((kind === "site_visit" || kind === "consult") && when && contactId) {
    try {
      const cals = (await ghl(`/calendars/?locationId=${encodeURIComponent(loc)}`, token, {}, CAL_VERSION))?.calendars || [];
      const picked = map?.[kind + "_calendar"];
      const cal = (picked && cals.find((c: any) => c.id === picked)) || bestCalendar(cals, kind);
      if (!cal) result.errors.push(`No calendar found for a ${kind === "consult" ? "consultation call" : "site visit"} - pick one under Stages on the Results page.`);
      else {
        const mins = Number(cal.slotDuration) && /hour/i.test(String(cal.slotDurationUnit || "")) ? Number(cal.slotDuration) * 60 : Number(cal.slotDuration) || (kind === "consult" ? 30 : 60);
        const start = new Date(when), end = new Date(start.getTime() + mins * 60e3);
        const assignedUserId = calendarUser(cal);
        const base = {
          calendarId: cal.id, locationId: loc, contactId, startTime: start.toISOString(), endTime: end.toISOString(),
          title: `${kind === "consult" || visitIsConsult ? "Consultation call" : "Site visit"} - ${lead.name || "new lead"}${address && kind === "site_visit" && !visitIsConsult ? ` - ${address}` : ""}`,
          appointmentStatus: "confirmed", ignoreFreeSlotValidation: true, ignoreDateRange: true, toNotify: true,
          ...(assignedUserId ? { assignedUserId } : {}),
        };
        const book = (body: any) => ghl(`/calendars/events/appointments`, token, { method: "POST", body: JSON.stringify(body) }, CAL_VERSION);
        let appt: any;
        // The address goes on the booking too; if GHL won't take it there, book without it.
        if (address) { try { appt = await book({ ...base, meetingLocationType: "address", address }); } catch { appt = await book(base); } }
        else appt = await book(base);
        result.appointment = appt?.id || appt?.appointment?.id || true; result.calendar = cal.name;
      }
    } catch (e) { result.errors.push("Couldn't book it in their calendar: " + String((e as any)?.message || e).slice(0, 160)); }
  }

  // Leave the notes on the contact so the client sees them. No caller name: clients
  // shouldn't know who on the team rang each lead.
  if (contactId) {
    const label: Record<string, string> = { site_visit: "Site visit booked", consult_call: "Consultation call booked", not_interested: "Not interested", disqualified: "Not a fit", wrong_number: "Wrong number", no_answer: `No answer (call ${Number(lead.attempts) || 1} of 6)`, unreachable: "No answer after 6 calls", call_back: "Call back" };
    const whenText = when ? ` for ${new Date(when).toLocaleString("en-NZ", { timeZone: "Pacific/Auckland", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}` : outcome === "consult_call" ? " - ASAP, no set time (please call them as soon as you can)" : "";
    try { await ghl(`/contacts/${encodeURIComponent(contactId)}/notes`, token, { method: "POST", body: JSON.stringify({ body: `${visitIsConsult ? "Consultation call booked" : label[outcome] || outcome}${whenText} - called by Mr Priceless.${note ? "\n\n" + note : ""}` }) }); result.note = true; }
    catch { /* a note is a nice-to-have */ }
  }
  if (!result.errors.length) delete result.errors;
  await admin.from("client_leads").update({ ghl_sync: result }).eq("id", lead.id);
  return result;
}

// ───────── The client's own moves (client portal) into their GoHighLevel ─────────
// The portal is the client's only screen; their GHL mirrors it so GHL's own
// automations (texts, emails) run off the same stages. portal_update_lead
// (sql/113) marks the lead (ghl_push_at) and calls { action: "portal_push" }
// straight away; anything that didn't go through is retried by the 5-minute
// sync. It always mirrors where the lead is now, so repeats are harmless.
//   new -> Rep to contact · no_answer / call_scheduled -> Stuck (as Carmen's)
//   site_visit -> Site visit stage + their site visit calendar (moved, not
//   doubled, when the time changes) · quote_to_send / quote_sent -> a stage
//   named like that · won / lost -> the opportunity marked won / lost (and a
//   Won / Lost stage if they have one) · not_qualified -> Disqualified.
// A note goes on the contact each time, with what the client wrote.
const PORTAL_STAGE_MATCH: Record<string, RegExp[]> = {
  rep_to_contact: [/rep\s*to\s*contact/i, /new\s*lead/i],
  quote_to_send: [/quote.*(to\s*(send|do|be\s*sent)|needed|pending|required|prep)/i, /(need|needs|to)\s*quote/i, /visit\s*(done|complete)|measured/i],
  quote_sent: [/quote.*(sent|given|delivered|follow)/i, /quoted/i, /proposal\s*sent|estimate\s*sent/i],
  won: [/\bwon\b|closed\s*won|job\s*(booked|won)|sold|accepted/i],
  lost: [/\blost\b|closed\s*lost|not\s*going\s*ahead|declined/i],
  // Tried 3 times (24 Nov 2026): their Nurture stage if they have one, else Stuck.
  nurture: [/nurtur/i, /long[\s-]*term/i, ...STAGE_MATCH.stuck],
};
const PORTAL_KIND: Record<string, string> = {
  new: "rep_to_contact", no_answer: "stuck", call_scheduled: "stuck", site_visit: "site_visit",
  quote_to_send: "quote_to_send", quote_sent: "quote_sent", won: "won", lost: "lost", not_qualified: "disqualified",
  nurture: "nurture",
};
const PORTAL_LABEL: Record<string, string> = {
  new: "Back to new", no_answer: "Didn't answer", call_scheduled: "Call back booked", site_visit: "Site visit booked",
  quote_to_send: "Quote to send", quote_sent: "Quote sent", won: "Job won", lost: "Job lost", not_qualified: "Not qualified",
  nurture: "Moved to Nurture (tried 3 times)",
};
const nzWhen = (iso: string) => new Date(iso).toLocaleString("en-NZ", { timeZone: "Pacific/Auckland", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

async function pushPortalStage(admin: any, leadId: string) {
  const { data: lead } = await admin.from("client_leads")
    .select("id, client_id, name, external_lead_id, ghl_contact_id, ghl_opp_id, client_stage, client_log, client_next_at, address, job_scope, quote_amount, job_value, lost_reason, ghl_sync")
    .eq("id", leadId).maybeSingle();
  if (!lead) return { error: "Lead not found." };
  const done = async (result: any) => {
    // Keep the appointment we made earlier, so a moved visit moves the same one.
    const prevAppt = lead.ghl_sync?.portal_appointment || null;
    const out = { ...result, source: "portal", portal_appointment: result.portal_appointment || prevAppt || undefined };
    if (!out.errors?.length) delete out.errors;
    await admin.from("client_leads").update({ ghl_sync: out, ghl_push_at: null }).eq("id", lead.id);
    return out;
  };
  const log = Array.isArray(lead.client_log) ? lead.client_log : [];
  const last = [...log].reverse().find((e: any) => e && typeof e === "object" && e.stage);
  const st = lead.client_stage;
  if (!st || !last) return done({ at: new Date().toISOString(), skipped: true, reason: "The client hasn't moved this lead." });
  const kind = PORTAL_KIND[st];
  const isGhl = String(lead.external_lead_id || "").startsWith("ghl");
  if (!kind || (!isGhl && !lead.ghl_contact_id)) return done({ at: new Date().toISOString(), stage_picked: st, skipped: true, reason: "This lead didn't come from GoHighLevel." });
  const { data: conn } = await admin.from("client_ghl").select("location_id, token").eq("client_id", lead.client_id).maybeSingle();
  if (!conn) return done({ at: new Date().toISOString(), stage_picked: st, skipped: true, reason: "This client isn't connected to GoHighLevel." });
  const { data: map } = await admin.from("lead_stage_map").select("*").eq("client_id", lead.client_id).maybeSingle();
  const result: any = { at: new Date().toISOString(), stage_picked: st, errors: [] as string[] };
  const loc = conn.location_id, token = conn.token;
  const oppId = lead.ghl_opp_id || (String(lead.external_lead_id).startsWith("ghl:") ? String(lead.external_lead_id).slice(4) : null);
  let contactId = lead.ghl_contact_id || (String(lead.external_lead_id).startsWith("ghlc:") ? String(lead.external_lead_id).slice(5) : null);

  try {
    const pipes = (await ghl(`/opportunities/pipelines?locationId=${encodeURIComponent(loc)}`, token))?.pipelines || [];
    let opp: any = null;
    if (oppId) { opp = (await ghl(`/opportunities/${encodeURIComponent(oppId)}`, token))?.opportunity || null; contactId = contactId || opp?.contactId; }
    const pipe = pipes.find((p: any) => p.id === opp?.pipelineId) || pipes[0];
    const mine = (pipe?.stages || []).map((s: any) => ({ ...s, pipeline_id: pipe.id }));
    const all = pipes.flatMap((p: any) => (p.stages || []).map((s: any) => ({ ...s, pipeline_id: p.id })));
    const find = (k: string) => {
      const picked = map?.[k + "_stage"] && all.find((s: any) => s.id === map[k + "_stage"]);
      if (picked) return picked;
      const res = PORTAL_STAGE_MATCH[k] || STAGE_MATCH[k] || [];
      for (const re of res) { const hit = mine.find((s: any) => re.test(s.name || "") && !/to\s*be\s*booked|not\s*booked/i.test(s.name || "")); if (hit) return hit; }
      return null;
    };
    const stage = find(kind);
    const status = kind === "won" ? "won" : kind === "lost" ? "lost" : "open";
    const value = st === "won" ? Number(lead.job_value) || null : st === "quote_sent" ? Number(lead.quote_amount) || null : null;
    if (!stage && status === "open") {
      const want: Record<string, string> = { rep_to_contact: "Rep to contact", stuck: "Stuck", site_visit: "Site visit", quote_to_send: "Quote to send", quote_sent: "Quote sent", disqualified: "Disqualified", nurture: "Nurture or Stuck" };
      result.errors.push(`Their GoHighLevel has no "${want[kind] || kind}" stage, so the lead wasn't moved there.`);
    }
    const body: any = { status, ...(stage ? { pipelineId: stage.pipeline_id, pipelineStageId: stage.id } : {}), ...(value ? { monetaryValue: value } : {}) };
    if (opp && (stage || status !== "open")) {
      await ghl(`/opportunities/${encodeURIComponent(opp.id)}`, token, { method: "PUT", body: JSON.stringify(body) });
      result.moved = true; if (stage) result.stage = stage.name; if (status !== "open") result.status = status;
    } else if (!opp && contactId && stage) {
      const made = await ghl(`/opportunities/`, token, { method: "POST", body: JSON.stringify({ locationId: loc, contactId, name: lead.name || "New lead", ...body }) });
      result.moved = true; result.stage = stage.name; result.created_opportunity = made?.opportunity?.id || true;
    }
  } catch (e) { result.errors.push("Couldn't move it in GoHighLevel: " + String((e as any)?.message || e).slice(0, 160)); }

    // A site visit: the address on the contact (and any address field) and the
  // scope in their "Scope of Work" field, same as Carmen's bookings.
  if (st === "site_visit" && (lead.address || lead.job_scope)) {
    await fillJobFields(loc, token, contactId, oppId || (typeof result.created_opportunity === "string" ? result.created_opportunity : null), String(lead.address || "").trim().slice(0, 240), String(lead.job_scope || "").trim().slice(0, 2000), result);
  }
  // A site visit with a time: in their site visit calendar (moving the one we made before).
  if (st === "site_visit" && lead.client_next_at && contactId) {
    try {
      const cals = (await ghl(`/calendars/?locationId=${encodeURIComponent(loc)}`, token, {}, CAL_VERSION))?.calendars || [];
      const cal = (map?.site_visit_calendar && cals.find((c: any) => c.id === map.site_visit_calendar)) || bestCalendar(cals, "site_visit");
      if (!cal) result.errors.push("No site visit calendar in their GoHighLevel - pick one under Stages on Lead calling setup.");
      else {
        const mins = Number(cal.slotDuration) && /hour/i.test(String(cal.slotDurationUnit || "")) ? Number(cal.slotDuration) * 60 : Number(cal.slotDuration) || 60;
        const start = new Date(lead.client_next_at), end = new Date(start.getTime() + mins * 60e3);
        const assignedUserId = calendarUser(cal);
        const address = String(lead.address || "").trim().slice(0, 240);
        const appt = { calendarId: cal.id, locationId: loc, contactId, startTime: start.toISOString(), endTime: end.toISOString(),
          title: `Site visit - ${lead.name || "new lead"}${address ? ` - ${address}` : ""}`, appointmentStatus: "confirmed",
          ignoreFreeSlotValidation: true, ignoreDateRange: true, toNotify: true, ...(assignedUserId ? { assignedUserId } : {}) };
        const prev = lead.ghl_sync?.portal_appointment;
        // The address goes on the booking as its location; if GHL won't take it there, book without it.
        const withAddr: any = address ? { ...appt, meetingLocationType: "address", address } : appt;
        const send = async (method: string, path: string) => {
          try { return await ghl(path, token, { method, body: JSON.stringify(withAddr) }, CAL_VERSION); }
          catch (e) { if (withAddr === appt) throw e; return await ghl(path, token, { method, body: JSON.stringify(appt) }, CAL_VERSION); }
        };
        let id: string | null = null;
        if (prev && typeof prev === "string") {
          try { await send("PUT", `/calendars/events/appointments/${encodeURIComponent(prev)}`); id = prev; result.appointment_moved = true; }
          catch { id = null; }
        }
        if (!id) {
          const r = await send("POST", `/calendars/events/appointments`);
          id = r?.id || r?.appointment?.id || null;
        }
        result.calendar = cal.name; result.appointment = true;
        if (id) result.portal_appointment = id;
      }
    } catch (e) { result.errors.push("Couldn't put the site visit in their GoHighLevel calendar: " + String((e as any)?.message || e).slice(0, 160)); }
  }

  if (contactId) {
    const when = (st === "site_visit" || st === "call_scheduled") && lead.client_next_at ? ` for ${nzWhen(lead.client_next_at)}` : "";
    const money = st === "quote_sent" && lead.quote_amount ? ` ($${Number(lead.quote_amount).toLocaleString("en-NZ")})` : st === "won" && lead.job_value ? ` ($${Number(lead.job_value).toLocaleString("en-NZ")})` : "";
    const why = (st === "lost" || st === "not_qualified") && lead.lost_reason ? ` - ${lead.lost_reason}` : "";
    const text = `${PORTAL_LABEL[st] || st}${when}${money}${why} - updated in the Mr Priceless app.${last.note ? "\n\n" + String(last.note).slice(0, 2000) : ""}`;
    try { await ghl(`/contacts/${encodeURIComponent(contactId)}/notes`, token, { method: "POST", body: JSON.stringify({ body: text }) }); result.note = true; }
    catch { /* a note is a nice-to-have */ }
  }
  return done(result);
}
// Pushes that didn't go through straight away (the 5-minute run picks them up).
async function pushPending(admin: any, deadline: number) {
  const { data } = await admin.from("client_leads").select("id").not("ghl_push_at", "is", null)
    .lt("ghl_push_at", new Date(Date.now() - 60e3).toISOString()).order("ghl_push_at").limit(20);
  let n = 0;
  for (const r of data || []) {
    if (Date.now() > deadline) break;
    try { await pushPortalStage(admin, r.id); n++; } catch (e) { console.warn("sync-ghl-leads: portal push failed:", String((e as any)?.message || e).slice(0, 120)); }
  }
  return n;
}

// What's already booked in a client's GoHighLevel calendar(s) - the site visit
// and consultation calendars the outcome buttons book into - from yesterday to
// 6 weeks out, so the caller can see which times are taken. Read-only.
async function bookedTimes(admin: any, clientId: string) {
  const { data: conn } = await admin.from("client_ghl").select("location_id, token").eq("client_id", clientId).maybeSingle();
  if (!conn) return { error: "This client isn't connected to GoHighLevel." };
  const { data: map } = await admin.from("lead_stage_map").select("*").eq("client_id", clientId).maybeSingle();
  const loc = conn.location_id, token = conn.token;
  const cals = (await ghl(`/calendars/?locationId=${encodeURIComponent(loc)}`, token, {}, CAL_VERSION))?.calendars || [];
  const pick = (kind: string) => (map?.[kind + "_calendar"] && cals.find((c: any) => c.id === map[kind + "_calendar"])) || bestCalendar(cals, kind);
  const use = [pick("site_visit"), pick("consult")].filter(Boolean).filter((c: any, i: number, a: any[]) => a.findIndex((x: any) => x.id === c.id) === i);
  if (!use.length) return { error: "No booking calendar found in their GoHighLevel.", events: [] };
  const from = Date.now() - 86400e3, to = Date.now() + 42 * 86400e3;
  const events: any[] = [], errors: string[] = [];
  for (const cal of use) {
    try {
      const r = await ghl(`/calendars/events?locationId=${encodeURIComponent(loc)}&calendarId=${encodeURIComponent(cal.id)}&startTime=${from}&endTime=${to}`, token, {}, CAL_VERSION);
      for (const e of r?.events || []) {
        const status = String(e.appointmentStatus || e.status || "").toLowerCase();
        if (/cancel|invalid|noshow|no_show/.test(status) || e.deleted) continue;
        if (!e.startTime) continue;
        events.push({ start: new Date(e.startTime).toISOString(), end: e.endTime ? new Date(e.endTime).toISOString() : null, title: String(e.title || "").slice(0, 160), calendar: cal.name || "", status });
      }
    } catch (e) { errors.push(`${cal.name || "Calendar"}: ${String((e as any)?.message || e).slice(0, 120)}`); }
  }
  events.sort((a, b) => a.start.localeCompare(b.start));
  return { events, calendars: use.map((c: any) => c.name || ""), ...(errors.length ? { error: errors.join("; ") } : {}) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const ANON = Deno.env.get("SUPABASE_ANON_KEY");
  if (!SUPABASE_URL || !SERVICE || !ANON) return json({ error: "Server misconfigured." }, 500);
  const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });

  const cronHeader = req.headers.get("x-cron-secret");
  if (cronHeader) {
    const { data: secret } = await admin.from("app_secrets").select("value").eq("name", "leads_cron_secret").maybeSingle();
    if (!secret?.value || secret.value !== cronHeader) return json({ error: "Unauthorized." }, 401);
    let cb: any = {};
    try { cb = (await req.json()) ?? {}; } catch { cb = {}; }
    if (cb.action === "inspect") return json(await inspect(admin));
    if (cb.action === "check_outcomes") return json(await checkOutcomes(admin));
    if (cb.action === "import_history") return json(await importHistory(admin, cb.dry !== false, Math.max(0, Number(cb.offset) || 0), cb.old_open === true));
    if (cb.action === "portal_push") return json(cb.lead_id ? await pushPortalStage(admin, String(cb.lead_id)) : { error: "lead_id is needed." });
    return json(await syncAll(admin));
  }

  const authed = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false }, global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
  const { data: userData } = await authed.auth.getUser();
  const email = userData?.user?.email;
  if (!email) return json({ error: "Unauthorized." }, 401);
  const { data: allowed } = await admin.from("allowlist").select("email").ilike("email", email).maybeSingle();
  if (!allowed) return json({ error: "Unauthorized." }, 401);
  let body: any = {};
  try { body = (await req.json()) ?? {}; } catch { body = {}; }
  if (body.action === "sync") return json(await syncAll(admin));
  if (body.action === "outcome"){
    if (!body.lead_id || !body.outcome) return json({ error: "lead_id and outcome are needed." }, 400);
    return json(await applyOutcome(admin, body.lead_id, body.outcome, body.when || null, String(body.note || "").slice(0, 2000), { address: body.address || "", scope: body.scope || "" }));
  }
  if (body.action === "check_outcomes"){
    try { return json(await checkOutcomes(admin, body.client_id || null)); } catch (e) { return json({ error: String((e as any)?.message || e) }); }
  }
  if (body.action === "booked"){
    if (!body.client_id) return json({ error: "client_id is needed." }, 400);
    try { return json(await bookedTimes(admin, body.client_id)); } catch (e) { return json({ error: String((e as any)?.message || e), events: [] }); }
  }
  if (body.action === "setup"){
    if (!body.client_id) return json({ error: "client_id is needed." }, 400);
    try { return json(await clientSetup(admin, body.client_id)); } catch (e) { return json({ error: String((e as any)?.message || e) }); }
  }
  return json({ error: "Unknown action." }, 400);
});
