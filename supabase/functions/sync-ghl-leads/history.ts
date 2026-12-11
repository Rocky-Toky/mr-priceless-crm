// GoHighLevel history into each client's app (Rocky, 11 Dec 2026: "put all of
// the GHL data into the individual clients' [apps] except for new leads ...
// make sure they don't get spammed with text messages ... then make sure the
// conversion events fire for them all so Meta can focus on getting the best
// leads"). Pure planning, no network or database, so it can be tested
// (history_test.ts); index.ts's importHistory reads GHL and writes the plan.
//
// For each opportunity in the client's GHL that has moved past new:
//   - won -> Job won (with its value), lost / abandoned -> Job lost (or Not
//     qualified when the stage says so), an open stage -> what its name says
//     (the same rules as portal_ghl_stage in sql/113, plus Nurture);
//   - brand new leads are left alone: Rep to contact, Stuck, New, No answer,
//     and any stage name we can't read.
// Already in the app (same opportunity, or the same contact / phone / email
// within 30 days): its stage moves forward to the GHL one. Never back, never
// off Job won, never over a stage the client (or the team) picked in the app.
// Not in the app: added as a lead that moved on in GHL (follow_status in_ghl),
// so it never reaches Call now, the new-lead alert or the 9am / 3pm text.
// Except an open one (site visit, quote, follow up, nurture) that hasn't moved
// in GHL for 90+ days: that stays in GHL only, so the client's pipeline isn't
// filled with old jobs (counted as old_open; keepOldOpen brings them in too).
// Won / lost / not a fit come in whatever their age (history, off the board).
// Each move is a client_log entry by "Mr Priceless" (team), dated when it
// happened in GHL, like a move made from the team preview. Nothing here sends
// anything: quote_chased_at is set so no quote chase goes, client_next_at is
// left empty so no follow-up or visit reminder goes.

export const NOTE = "From their GoHighLevel";
const DAY = 86400e3;
export const MATCH_WINDOW_MS = 30 * DAY;
export const OLD_OPEN_MS = 90 * DAY;
const CLOSED_STAGES = new Set(["won", "lost", "not_qualified"]);

export const RANK: Record<string, number> = {
  new: 0, no_answer: 1, nurture: 1, call_scheduled: 2, site_visit: 3, quote_to_send: 4, quote_sent: 5, won: 6, lost: 7, not_qualified: 7,
};
const FOLLOW_STAGE: Record<string, string> = {
  no_answer: "no_answer", unreachable: "lost", call_back: "call_scheduled", consult_call: "call_scheduled", site_visit: "site_visit",
  booked: "site_visit", disqualified: "not_qualified", wrong_number: "not_qualified", not_interested: "lost",
};

// portal_ghl_stage (sql/113) - keep in step.
export function ghlStageName(name: string): string | null {
  const n = String(name || "");
  if (/(won|sold|accepted|signed|job booked|in progress|complete)/i.test(n)) return "won";
  if (/(disqualif|not a fit|unqualif|junk|spam|wrong number)/i.test(n)) return "not_qualified";
  if (/(lost|dead|abandon|not interested|declined|no go)/i.test(n)) return "lost";
  if (/(quote|proposal|estimate)/i.test(n) && /(sent|given|delivered|follow)/i.test(n)) return "quote_sent";
  if (/(quote|proposal|estimate|measure)/i.test(n)) return "quote_to_send";
  if (/(site visit|visit|appointment|booked|consult|meeting|inspection)/i.test(n)) return "site_visit";
  if (/(call ?back|follow ?up|contacted|in contact|nurture)/i.test(n)) return "call_scheduled";
  return null;
}

// Brand new or never reached: left as they are.
export const LEAVE_ALONE = /rep\s*to\s*contact|\bstuck\b|^\s*new\b|new\s*(lead|enquiry|inquiry)|un-?contacted|not\s*contacted|no\s*answer|didn.?t\s*answer|no\s*response|unreachable|voice\s*mail/i;

// The app stage for a GHL opportunity, or null to leave it alone.
export function ghlToApp(stageName: string, status: string): string | null {
  const st = String(status || "open").toLowerCase(), n = String(stageName || "");
  if (st === "won") return "won";
  if (st === "lost" || st === "abandoned") return /(disqualif|not a fit|unqualif|junk|spam|wrong number)/i.test(n) ? "not_qualified" : "lost";
  if (LEAVE_ALONE.test(n)) return null;
  if (/nurture|long\s*term/i.test(n)) return "nurture";
  return ghlStageName(n);
}

const logOf = (r: any) => (Array.isArray(r?.client_log) ? r.client_log : []);
// Someone picked its stage in the app (the client, or the team from the preview).
export const pickedInApp = (r: any) => r?.client_stage != null && logOf(r).some((e: any) => e && typeof e === "object" && "stage" in e);

// portal_lead_stage (sql/113) - keep in step.
export function appStageOf(r: any): string {
  const p = pickedInApp(r);
  if (r.ghl_status === "won") {
    const at = Date.parse(r.client_stage_at || ""), closed = Date.parse(r.ghl_closed_at || r.client_stage_at || "");
    if (!(p && at > closed)) return "won";
  }
  if (p) return r.client_stage;
  if (r.follow_status === "in_ghl") return ghlStageName(r.status) || "new";
  return FOLLOW_STAGE[r.follow_status] || "new";
}

const last9 = (p: any) => String(p || "").replace(/\D/g, "").slice(-9);
const clean = (s: unknown, n = 200) => String(s ?? "").trim().slice(0, n);
const t = (s: any) => Date.parse(s || "") || 0;
const oppAt = (o: any) => t(o.createdAt || o.dateAdded);
// When it reached that stage in GHL.
const movedAt = (o: any, nowIso: string) => {
  const st = String(o.status || "open").toLowerCase();
  const at = st === "open" ? (o.lastStageChangeAt || o.updatedAt) : (o.lastStatusChangeAt || o.lastStageChangeAt || o.updatedAt);
  const ms = Math.max(t(at) || 0, oppAt(o) || 0);
  return ms ? new Date(Math.min(ms, Date.parse(nowIso))).toISOString() : nowIso;
};

export type Plan = {
  updates: { id: string; patch: Record<string, unknown> }[];
  inserts: Record<string, unknown>[];
  counts: {
    opportunities: number; left_new: number; unknown_stage: number; no_contact: number;
    kept_picked: number; kept_ahead: number; same: number; duplicate: number;
    update: Record<string, number>; insert: Record<string, number>; insert_last_90d: number; update_last_90d: number;
    old_open: Record<string, number>;   // open, not moved in GHL for 90+ days, not in the app (left out unless keepOldOpen)
  };
  unknown_names: Record<string, number>;
};

// What to change for one client. rows = every client_leads row they have.
export function planImport(clientId: string, opps: any[], stageName: Map<string, string>, rows: any[], nowIso = new Date().toISOString(), opts: { keepOldOpen?: boolean } = {}): Plan {
  const now = Date.parse(nowIso);
  const plan: Plan = {
    updates: [], inserts: [],
    counts: { opportunities: opps.length, left_new: 0, unknown_stage: 0, no_contact: 0, kept_picked: 0, kept_ahead: 0, same: 0, duplicate: 0, update: {}, insert: {}, insert_last_90d: 0, update_last_90d: 0, old_open: {} },
    unknown_names: {},
  };
  const byExt = new Map<string, any>(), byOpp = new Map<string, any>();
  const byCid = new Map<string, any[]>(), byPhone = new Map<string, any[]>(), byEmail = new Map<string, any[]>();
  const push = (m: Map<string, any[]>, k: string, r: any) => { if (k) m.set(k, [...(m.get(k) || []), r]); };
  for (const r of rows) {
    if (r.external_lead_id) byExt.set(r.external_lead_id, r);
    if (r.ghl_opp_id) byOpp.set(String(r.ghl_opp_id), r);
    // A row made from another opportunity belongs to that one, not to every opportunity of the contact.
    if (r.ghl_contact_id && !String(r.external_lead_id || "").startsWith("ghl:")) push(byCid, String(r.ghl_contact_id), r);
    const p = last9(r.phone); if (p.length === 9) push(byPhone, p, r);
    const e = String(r.email || "").trim().toLowerCase(); if (e) push(byEmail, e, r);
  }
  const rowAt = (r: any) => t(r.lead_created_at || r.created_at);
  const closest = (list: any[] | undefined, at: number) => {
    let best: any = null, gap = Infinity;
    for (const r of list || []) {
      const g = Math.abs(rowAt(r) - at);
      if (g <= MATCH_WINDOW_MS && g < gap) { best = r; gap = g; }
    }
    return best;
  };
  const touched = new Set<string>(), added = new Set<string>();
  // Newest moves first, so a person's latest opportunity is the one that counts.
  const sorted = [...opps].sort((a, b) => t(b.updatedAt || b.lastStageChangeAt) - t(a.updatedAt || a.lastStageChangeAt));
  for (const o of sorted) {
    const name = stageName.get(o.pipelineStageId) || "";
    const st = ghlToApp(name, o.status);
    if (!st) {
      if (String(o.status || "open").toLowerCase() === "open" && name && !LEAVE_ALONE.test(name)) {
        plan.counts.unknown_stage++; plan.unknown_names[name.slice(0, 60)] = (plan.unknown_names[name.slice(0, 60)] || 0) + 1;
      } else plan.counts.left_new++;
      continue;
    }
    const c = o.contact || {}, cid = String(o.contactId || c.id || "");
    const phone = clean(c.phone, 40), email = clean(c.email, 200).toLowerCase();
    const at = oppAt(o) || now;
    const r = byExt.get("ghl:" + o.id) || byOpp.get(String(o.id))
      || closest(cid ? byCid.get(cid) : undefined, at)
      || (last9(phone).length === 9 ? closest(byPhone.get(last9(phone)), at) : null)
      || (email ? closest(byEmail.get(email), at) : null);
    const when = movedAt(o, nowIso);
    const value = Number(o.monetaryValue) > 0 ? Number(o.monetaryValue) : null;
    const entry: Record<string, unknown> = { at: when, stage: st, by: "Mr Priceless", team: true, note: NOTE };
    if (value && (st === "quote_sent" || st === "won")) entry.amount = value;
    const extra: Record<string, unknown> = {};
    if (st === "quote_sent") { extra.quote_sent_at = when; extra.quote_chased_at = nowIso; if (value) extra.quote_amount = value; }
    if (st === "won") {
      if (value) extra.job_value = value;
      if (String(o.status || "").toLowerCase() === "won") { extra.ghl_status = "won"; extra.ghl_closed_at = o.lastStatusChangeAt || when; extra.ghl_value = value; }
    }
    if (st === "lost" || st === "not_qualified") extra.lost_reason = clean(`Marked ${st === "lost" ? "lost" : "not a fit"} in GoHighLevel${name ? ` (${name})` : ""}`, 200);
    const recent = at > now - 90 * DAY;

    if (r) {
      if (touched.has(r.id)) { plan.counts.duplicate++; continue; }
      touched.add(r.id);
      if (pickedInApp(r)) { plan.counts.kept_picked++; continue; }
      const cur = appStageOf(r);
      if (cur === st) { plan.counts.same++; continue; }
      // Forward only, never off Job won - but a job won in GHL beats our "lost" (e.g. we couldn't reach them, they rang back).
      if (cur === "won" || (st !== "won" && RANK[st] <= (RANK[cur] ?? 0))) { plan.counts.kept_ahead++; continue; }
      const patch: Record<string, unknown> = {
        client_stage: st, client_stage_at: when, client_log: [...logOf(r), { ...entry, from: cur }],
        client_next_at: null, client_call_due_at: null, ...extra,
      };
      if (r.follow_status === "old") patch.follow_status = "in_ghl";   // old leads don't show in the app
      if (!r.ghl_opp_id && !String(r.external_lead_id || "").startsWith("ghl:")) patch.ghl_opp_id = String(o.id);
      if (!r.ghl_contact_id && cid) patch.ghl_contact_id = cid;
      plan.updates.push({ id: r.id, patch });
      plan.counts.update[st] = (plan.counts.update[st] || 0) + 1;
      if (recent) plan.counts.update_last_90d++;
      continue;
    }
    if (!phone && !email) { plan.counts.no_contact++; continue; }
    if (!CLOSED_STAGES.has(st) && t(when) < now - OLD_OPEN_MS) {
      plan.counts.old_open[st] = (plan.counts.old_open[st] || 0) + 1;
      if (!opts.keepOldOpen) continue;
    }
    const person = cid || last9(phone) || email;
    if (added.has(person)) { plan.counts.duplicate++; continue; }
    added.add(person);
    plan.inserts.push({
      client_id: clientId, external_lead_id: "ghl:" + o.id, source: "ghl", ghl_contact_id: cid || null, ghl_opp_id: String(o.id),
      name: clean(c.name || c.contactName || [c.firstName, c.lastName].filter(Boolean).join(" ") || o.name) || "No name", phone, email,
      status: clean(name || o.status || "", 100), form_name: clean(o.source || c.source || "GoHighLevel", 120),
      answers: [], ad_info: {}, details_at: nowIso, lead_created_at: new Date(at).toISOString(), follow_status: "in_ghl",
      client_stage: st, client_stage_at: when, client_log: [entry], ...extra,
    });
    plan.counts.insert[st] = (plan.counts.insert[st] || 0) + 1;
    if (recent) plan.counts.insert_last_90d++;
  }
  return plan;
}
