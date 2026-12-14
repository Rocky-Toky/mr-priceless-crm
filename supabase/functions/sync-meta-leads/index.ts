// Edge Function: sync-meta-leads
// Copies Mr Priceless's own Facebook / Instagram lead-form enquiries (the ones
// in Meta's Leads Center) into inbound_leads, for Sales → Inbound leads.
//
//   Scheduled (sql/116 pg_cron, every 5 minutes, only once a page is picked):
//     header x-cron-secret matches app_secrets.inbound_cron_secret.
//   Signed-in allowlisted user:
//     { action: "pages" }              the Facebook pages the token can see
//     { action: "pick", page_ids }     which page(s) the leads come from
//     { action: "sync" }               copy new leads in now
//     { action: "capi_setup", client_id }  find or make the client's Meta dataset (sql/175)
//     { action: "capi_send" }          send waiting lead stage events to Meta now (also cron)
//   Cron secret only:
//     { action: "capi_link", dry, offset }  find the Facebook lead IDs of leads that came in
//                                      through GHL or by hand, so their stages reach Meta (sql/176)
//
// Uses the META_SYSTEM_USER_TOKEN function secret (the same one sync-client-ads
// uses). For leads it needs the Mr Priceless page assigned to that system user
// and the leads_retrieval, pages_show_list, pages_read_engagement and
// pages_manage_ads permissions. Each run re-reads the last 2 hours; the first
// run catches up on 90 days. Logs carry counts only.

import { createClient } from "npm:@supabase/supabase-js@2";
import { BATCH, buildEvent, type CrmEvent, eventsBody, type MetaLead, MAX_TRIES, pickLinks, tooOld } from "./capi.ts";
import { FORM_FIELDS, FORM_FIELDS_MIN, formDetailRow } from "./forms.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });

const GRAPH = "https://graph.facebook.com/v21.0";
const FIRST_RUN_MS = 90 * 86400e3;
const OVERLAP_MS = 2 * 3600e3;
const RUN_BUDGET_MS = 100e3;

async function graph(path: string, params: Record<string, string>, token: string) {
  const q = new URLSearchParams({ ...params, access_token: token });
  const res = await fetch(`${GRAPH}/${path}?${q}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.error) throw new Error(plainMetaError(body?.error, res.status));
  return body;
}
async function graphAll(path: string, params: Record<string, string>, token: string, maxPages = 20) {
  const out: any[] = [];
  let body = await graph(path, params, token);
  for (let i = 0; i < maxPages; i++) {
    out.push(...(Array.isArray(body?.data) ? body.data : []));
    const next = body?.paging?.next;
    if (!next) break;
    const res = await fetch(next);
    body = await res.json().catch(() => ({}));
    if (!res.ok || body?.error) throw new Error(plainMetaError(body?.error, res.status));
  }
  return out;
}
// Meta's errors, in words Rocky can act on.
export function plainMetaError(e: any, status: number) {
  const msg = String(e?.message || `Meta returned ${status}`);
  const code = Number(e?.code);
  if (code === 190) return "The Meta token has expired or been changed - make a new one (see the setup steps).";
  if (/leads_retrieval/i.test(msg) || (code === 200 && /lead/i.test(msg))) return "The Meta token can't read leads yet - it needs the leads_retrieval permission and Leads Access for the CRM (see the setup steps).";
  if (code === 10 || code === 200) return "The Meta token doesn't have permission for this page yet - assign the page to the system user (see the setup steps).";
  return msg.slice(0, 200);
}

// The lead form's answers, tidied: Meta keys like "what_trade_are_you_in?" → "What trade are you in?"
const tidyQ = (k: string) => { const t = String(k || "").replace(/_/g, " ").replace(/\s+/g, " ").trim(); return t ? t[0].toUpperCase() + t.slice(1) : ""; };
export function leadRow(l: any, pageId: string, formName: string) {
  const answers = (Array.isArray(l.field_data) ? l.field_data : []).map((f: any) => ({ key: String(f.name || ""), q: tidyQ(f.name), a: (Array.isArray(f.values) ? f.values : []).join(", ") }));
  const pick = (re: RegExp) => answers.find((x: any) => re.test(x.key))?.a || null;
  const first = pick(/^first_?name$/i), last = pick(/^last_?name$/i);
  return {
    meta_lead_id: String(l.id),
    created_at: l.created_time ? new Date(l.created_time).toISOString() : new Date().toISOString(),
    page_id: pageId,
    form_id: l.form_id ? String(l.form_id) : null,
    form_name: formName || null,
    ad_id: l.ad_id ? String(l.ad_id) : null,
    ad_name: l.ad_name || null,
    campaign_name: l.campaign_name || null,
    name: pick(/^full_?name$|^name$/i) || [first, last].filter(Boolean).join(" ") || null,
    phone: pick(/phone/i),
    email: pick(/e-?mail/i),
    business: pick(/company|business/i),
    answers: answers.filter((x: any) => !/^(full_?name|first_?name|last_?name|name|phone.*|e-?mail)$/i.test(x.key)).map(({ q, a }: any) => ({ q, a })),
    synced_at: new Date().toISOString(),
  };
}

const token = () => Deno.env.get("META_SYSTEM_USER_TOKEN") || "";
async function setStatus(admin: any, patch: Record<string, unknown>) {
  await admin.from("inbound_settings").upsert({ id: 1, ...patch, updated_at: new Date().toISOString() });
}

// The pages this token can see, with their own page tokens (needed to read leads).
async function pageList(t: string) {
  const pages = await graphAll("me/accounts", { fields: "id,name,access_token", limit: "100" }, t, 5);
  return pages.map((p: any) => ({ id: String(p.id), name: String(p.name || p.id), token: String(p.access_token || "") }));
}

export async function listPages(admin: any) {
  const t = token();
  if (!t) return { error: "The Meta token isn't set up on the CRM yet (see the setup steps)." };
  try {
    const pages = (await pageList(t)).map(({ id, name }) => ({ id, name }));
    await setStatus(admin, { pages, last_error: pages.length ? null : "The Meta token can't see any Facebook pages - assign the Mr Priceless page to the system user (see the setup steps)." });
    return { pages };
  } catch (e) {
    const msg = String((e as any)?.message || e);
    await setStatus(admin, { last_error: msg });
    return { error: msg };
  }
}

export async function syncLeads(admin: any) {
  const t = token();
  if (!t) { await setStatus(admin, { last_error: "The Meta token isn't set up on the CRM yet (see the setup steps)." }); return { connected: false }; }
  const started = Date.now();
  const { data: st } = await admin.from("inbound_settings").select("page_ids, cursor_at").eq("id", 1).maybeSingle();
  const picked: string[] = st?.page_ids || [];
  if (!picked.length) return { picked: 0 };
  const sinceMs = st?.cursor_at ? new Date(st.cursor_at).getTime() - OVERLAP_MS : Date.now() - FIRST_RUN_MS;
  const runAt = new Date().toISOString();
  try {
    const pages = (await pageList(t)).filter(p => picked.includes(p.id));
    if (!pages.length) throw new Error("The Meta token can't see the picked Facebook page any more - check the page is still assigned to the system user.");
    let saved = 0, forms = 0, complete = true;
    for (const p of pages) {
      const pt = p.token || t;
      const fl = await graphAll(`${p.id}/leadgen_forms`, { fields: "id,name,status", limit: "100" }, pt, 5);
      for (const f of fl) {
        if (Date.now() - started > RUN_BUDGET_MS) { complete = false; break; }
        forms++;
        const leads = await graphAll(`${f.id}/leads`, {
          fields: "id,created_time,field_data,ad_id,ad_name,campaign_name,form_id",
          filtering: JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: Math.floor(sinceMs / 1000) }]),
          limit: "100",
        }, pt);
        if (!leads.length) continue;
        const rows = leads.map((l: any) => leadRow(l, p.id, f.name));
        // New leads only: anything already here keeps the team's status and notes.
        const { data, error } = await admin.from("inbound_leads").upsert(rows, { onConflict: "meta_lead_id", ignoreDuplicates: true }).select("id");
        if (error) throw new Error("Couldn't save the leads: " + error.message);
        saved += (data || []).length;
      }
    }
    await setStatus(admin, { ...(complete ? { cursor_at: runAt } : {}), last_ok_at: runAt, last_error: null });
    console.log(`meta leads: ${saved} new from ${forms} form(s)`);
    return { saved, forms };
  } catch (e) {
    const msg = String((e as any)?.message || e).slice(0, 300);
    await setStatus(admin, { last_error: msg });
    console.log("meta leads sync failed: " + msg);
    return { error: msg };
  }
}

// ───────── Clients' own Pages (taking GoHighLevel out, 25 Nov 2026) ─────────
// For each client with a Meta ad account: which Page(s) their ads run under,
// whether our token can read that Page's lead forms (the Page needs to be
// shared with our system user, with leads access), how many forms, and how
// many leads Meta has had in 30 days. Saved to client_meta_pages (sql/121).
const actId = (raw: string) => { const t = String(raw || "").trim(); return t.startsWith("act_") ? t : `act_${t}`; };
async function clientPages(act: string, t: string): Promise<{ id: string; name: string }[]> {
  const found = new Map<string, string>();
  try {
    const pp = await graphAll(`${act}/promote_pages`, { fields: "id,name", limit: "50" }, t, 2);
    pp.forEach((p: any) => found.set(String(p.id), String(p.name || p.id)));
  } catch (_e) { /* fall back to the ads themselves */ }
  if (!found.size) {
    try {
      const ads = await graphAll(`${act}/ads`, { fields: "creative{effective_object_story_id,object_story_spec}", limit: "50" }, t, 2);
      for (const a of ads) {
        const pid = a?.creative?.object_story_spec?.page_id || String(a?.creative?.effective_object_story_id || "").split("_")[0];
        if (pid && /^\d{5,25}$/.test(String(pid))) found.set(String(pid), found.get(String(pid)) || String(pid));
      }
    } catch (_e) { /* nothing more we can do */ }
  }
  return [...found].map(([id, name]) => ({ id, name }));
}
// The forms on one Page into client_meta_forms (sql/178), with the questions etc. for the ones that matter:
// live, or with leads in the last 30 days (up to 15 a Page). Forms on that Page are replaced each check.
async function saveForms(admin: any, clientId: string, pageId: string, rows: any[], tk: string) {
  try {
    for (const fr of rows.filter((r) => r.status === "ACTIVE" || (r.leads_30d || 0) > 0).slice(0, 15)) {
      for (const fields of [FORM_FIELDS, FORM_FIELDS_MIN]) {
        try { Object.assign(fr, formDetailRow(await graph(fr.form_id, { fields }, tk))); break; } catch (_e) { /* ask again with fewer fields */ }
      }
    }
    await admin.from("client_meta_forms").delete().eq("client_id", clientId).eq("page_id", pageId);
    if (rows.length) {
      const { error } = await admin.from("client_meta_forms").upsert(rows, { onConflict: "client_id,form_id" });
      if (error) console.log("couldn't save lead forms: " + error.message.slice(0, 120));
    }
  } catch (e) {
    console.log("couldn't read lead forms: " + String((e as any)?.message || e).slice(0, 120));
  }
}

// onlyId: just one client (the onboarding checklist's "Sync their Meta leads" step, Rocky 11 Dec 2026).
export async function clientCheck(admin: any, onlyId?: string) {
  const t = token();
  if (!t) return { error: "The Meta token isn't set up on the CRM yet." };
  const started = Date.now();
  let q = admin.from("clients").select("id, meta_ad_account_id, meta_dataset_id, stage, is_test").not("meta_ad_account_id", "is", null).neq("meta_ad_account_id", "");
  if (onlyId) q = q.eq("id", onlyId);
  const { data: clients } = await q;
  if (onlyId && !(clients || []).length) return { error: "Add their Meta Ad Account ID first." };
  let mine: { id: string; name: string; token: string }[] = [];
  try { mine = await pageList(t); } catch (_e) { mine = []; }
  const since = Math.floor((Date.now() - 30 * 86400e3) / 1000);
  let pages = 0, readable = 0, notReadable = 0, noPage = 0, n = 0, dsSet = 0, dsFailed = 0;
  for (const c of clients || []) {
    // A client with a Meta ad account but no dataset yet gets one (found on their ad account, else made), so their
    // lead stages reach Meta from the start (Rocky, 14 Dec 2026: two onboarding clients' stages were waiting on it).
    if (!c.meta_dataset_id && !c.is_test && !["churned", "archived"].includes(String(c.stage || ""))) {
      const r: any = await capiSetup(admin, c.id);
      r.error ? dsFailed++ : dsSet++;
    }
    if (c.stage === "churned" && !onlyId) continue;
    if (Date.now() - started > 240e3) break;
    n++;
    const found = await clientPages(actId(c.meta_ad_account_id), t);
    const rows: any[] = [];
    if (!found.length) {
      noPage++;
      rows.push({ client_id: c.id, page_id: "", page_name: null, can_read: false, forms: null, meta_leads_30d: null, error: "Couldn't find which Facebook Page their ads run under", checked_at: new Date().toISOString() });
    }
    for (const pg of found) {
      pages++;
      const shared = mine.find(m => m.id === pg.id);
      const row: any = { client_id: c.id, page_id: pg.id, page_name: shared?.name || pg.name, can_read: false, forms: null, meta_leads_30d: null, error: null, checked_at: new Date().toISOString() };
      if (!shared) row.error = "Page isn't shared with our Meta system user yet";
      else {
        try {
          const forms = await graphAll(`${pg.id}/leadgen_forms`, { fields: "id,name,status", limit: "100" }, shared.token || t, 3);
          row.forms = forms.length;
          let count = 0;
          const formRows: any[] = [];
          for (const [k, f] of forms.entries()) {
            let n30: number | null = null;
            if (k < 25) {
              const leads = await graphAll(`${f.id}/leads`, { fields: "id", limit: "100", filtering: JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: since }]) }, shared.token || t, 5);
              n30 = leads.length; count += n30;
            }
            formRows.push({ client_id: c.id, form_id: String(f.id), page_id: pg.id, name: f.name ? String(f.name).slice(0, 200) : null, status: f.status || null, leads_30d: n30, checked_at: row.checked_at });
          }
          row.meta_leads_30d = count; row.can_read = true;
          // Ads -> Forms (Rocky, 14 Dec 2026): each live form's questions (the filter questions), Higher intent and
          // when it was made. Never holds up the Page check.
          await saveForms(admin, c.id, pg.id, formRows, shared.token || t);
        } catch (e) { row.error = String((e as any)?.message || e).slice(0, 200); }
      }
      row.can_read ? readable++ : notReadable++;
      rows.push(row);
    }
    await admin.from("client_meta_pages").delete().eq("client_id", c.id);
    if (rows.length) await admin.from("client_meta_pages").insert(rows);
  }
  console.log(`client pages: ${n} clients, ${pages} pages, ${readable} readable, ${notReadable} not, ${noPage} with no page; datasets set ${dsSet}, failed ${dsFailed}`);
  return { clients: n, pages, readable, not_readable: notReadable, no_page: noPage, datasets_set: dsSet, datasets_failed: dsFailed };
}

// ───────── Leads straight from clients' Pages (25 Nov 2026) ─────────
// Every 2 minutes (sql/121): for each Page we can read (client_meta_pages),
// every lead form's leads from the last 3 days. New ones go into client_leads
// as source 'meta' - unless that person is already in (same lead id, or the
// same phone / email in the last 60 days, e.g. from the GHL sync). Inserting
// fires the usual new-lead text and puts it in the client's Call now.
const CLIENT_LOOKBACK_MS = 3 * 86400e3;
const last9 = (p: any) => String(p || "").replace(/\D/g, "").slice(-9);
export function clientLeadRow(l: any, clientId: string, formName: string) {
  const r = leadRow(l, "", formName);
  const all = (Array.isArray(l.field_data) ? l.field_data : []).map((f: any) => ({ key: String(f.name || "").toLowerCase(), a: (Array.isArray(f.values) ? f.values : []).join(", ") }));
  const pick = (re: RegExp) => all.find((x: any) => re.test(x.key))?.a || "";
  const street = pick(/street|address/), suburb = pick(/suburb|city|town|location/), post = pick(/post_?code|zip/);
  const place = /^(street_address|city|suburb|town|post_?code|zip_?code|state|province|country)$/;
  return {
    client_id: clientId, external_lead_id: "meta:" + r.meta_lead_id, source: "meta",
    name: r.name || "No name", phone: r.phone || "", email: (r.email || "").toLowerCase(),
    status: "New lead", form_name: (formName || "Facebook lead form").slice(0, 120),
    answers: r.answers.filter((x: any) => !place.test(String(x.q).toLowerCase().replace(/ /g, "_"))),
    address: [street, suburb, post].filter(Boolean).join(", ").slice(0, 240) || null,
    city: (suburb || "").slice(0, 120) || null,
    ad_info: Object.fromEntries(Object.entries({ ad: r.ad_name, ad_id: r.ad_id, campaign: r.campaign_name, form: formName, form_id: r.form_id, source: "meta" }).filter(([, v]) => v)),
    details_at: new Date().toISOString(), lead_created_at: r.created_at, follow_status: "new",
  };
}
// A catch-up (Rocky, 8 Dec 2026: Meta had more leads than the clients' apps) reads further back: leads from
// a Page that was only just shared, or from before the 3-day window. Leads older than 2 hours never send the
// client a new-lead text or email (client_leads_portal_alert, sql/113), so a catch-up is quiet; they show in
// the client's app and the next 9am / 3pm "leads to call" text.
export async function clientLeadsSync(admin: any, lookbackMs = CLIENT_LOOKBACK_MS) {
  const t = token();
  if (!t) return { error: "The Meta token isn't set up on the CRM yet." };
  const started = Date.now();
  const { data: pages } = await admin.from("client_meta_pages").select("client_id, page_id, checked_at").eq("can_read", true).neq("page_id", "");
  if (!pages?.length) return { pages: 0 };
  const mine = await pageList(t);
  // No lead missed (Rocky, 8 Dec 2026: "ensure no leads get lost from now on"): each Page is read from the
  // last time it was read OK (client_meta_page_sync, sql/166), less an hour, so a Page that stopped working
  // for a while catches up once it's back - at least the last 3 days, at most 30. A Page read for the first
  // time only gets the last 3 days, never older leads.
  const { data: okRows } = await admin.from("client_meta_page_sync").select("client_id, page_id, last_ok_at");
  const lastOk = new Map<string, number>((okRows || []).map((r: any) => [r.client_id + "|" + r.page_id, new Date(r.last_ok_at).getTime()]));
  const sinceFor = (clientId: string, pid: string) => {
    const ok = lastOk.get(clientId + "|" + pid);
    const from = lookbackMs === CLIENT_LOOKBACK_MS && ok ? Math.max(started - 30 * 86400e3, Math.min(started - lookbackMs, ok - 3600e3)) : started - lookbackMs;
    return Math.floor(from / 1000);
  };
  let saved = 0, seen = 0, errors = 0, cut = false;
  const byClient = new Map<string, string[]>();
  for (const p of pages) byClient.set(p.client_id, [...(byClient.get(p.client_id) || []), p.page_id]);
  // The ones read longest ago go first, so a run that runs out of time never leaves the same clients out.
  const staleness = (clientId: string, pids: string[]) => Math.min(...pids.map(pid => lastOk.get(clientId + "|" + pid) || 0));
  const order = [...byClient].sort((a, b) => staleness(a[0], a[1]) - staleness(b[0], b[1]));
  for (const [clientId, pageIds] of order) {
    if (Date.now() - started > 90e3) { cut = true; break; }
    const okPages: string[] = [];
    const { data: have } = await admin.from("client_leads").select("id, external_lead_id, meta_lead_id, phone, email, lead_created_at, created_at")
      .eq("client_id", clientId).gte("created_at", new Date(Date.now() - 60 * 86400e3).toISOString()).limit(5000);
    const ext = new Set((have || []).map((r: any) => r.external_lead_id));
    const phones = new Set((have || []).map((r: any) => last9(r.phone)).filter((x: string) => x.length === 9));
    const emails = new Set((have || []).map((r: any) => String(r.email || "").toLowerCase()).filter(Boolean));
    const rows: any[] = [];
    const already: MetaLead[] = [];   // in the app another way (GHL, by hand): link them instead (sql/176)
    for (const pid of pageIds) {
      const pt = mine.find(m => m.id === pid)?.token || t;
      const since = sinceFor(clientId, pid);
      try {
        const forms = await graphAll(`${pid}/leadgen_forms`, { fields: "id,name", limit: "100" }, pt, 3);
        for (const f of forms) {
          const leads = await graphAll(`${f.id}/leads`, {
            fields: "id,created_time,field_data,ad_id,ad_name,campaign_name,form_id",
            filtering: JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: since }]), limit: "100",
          }, pt, 20);
          for (const l of leads) {
            seen++;
            const row = clientLeadRow(l, clientId, f.name);
            if (ext.has(row.external_lead_id)) continue;
            const ph = last9(row.phone), em = row.email;
            if ((ph.length === 9 && phones.has(ph)) || (em && emails.has(em))) { already.push({ id: row.external_lead_id.slice(5), phone: row.phone, email: row.email, created_at: row.lead_created_at }); continue; }
            if (!row.phone && !row.email) continue;
            ext.add(row.external_lead_id); if (ph.length === 9) phones.add(ph); if (em) emails.add(em);
            rows.push(row);
          }
        }
        okPages.push(pid);
      } catch (e) {
        errors++;
        await admin.from("client_meta_pages").update({ error: String((e as any)?.message || e).slice(0, 200) }).eq("client_id", clientId).eq("page_id", pid);
      }
    }
    // Same person already in from GHL or by hand, at about the same time: give that lead its
    // Facebook lead ID, so its stages go to Meta too (sql/176). Never holds up the sync.
    if (already.length) {
      for (const k of pickLinks(have || [], already)) {
        const { error } = await admin.from("client_leads").update({ meta_lead_id: k.meta_lead_id }).eq("id", k.id).is("meta_lead_id", null);
        if (error) console.log("couldn't link a lead to its Facebook lead: " + error.message.slice(0, 120));
      }
    }
    let stored = true;
    if (rows.length) {
      const { error } = await admin.from("client_leads").insert(rows);
      if (error) { errors++; stored = false; console.log("couldn't save client leads: " + error.message.slice(0, 120)); }
      else saved += rows.length;
    }
    // Only a Page whose leads were all read and saved moves on; anything else is read again next time.
    if (stored && okPages.length && lookbackMs === CLIENT_LOOKBACK_MS) {
      const at = new Date(started).toISOString();
      const { error } = await admin.from("client_meta_page_sync").upsert(okPages.map(pid => ({ client_id: clientId, page_id: pid, last_ok_at: at })), { onConflict: "client_id,page_id" });
      if (error) console.log("couldn't note the page sync time: " + error.message.slice(0, 120));
    }
  }
  // Once a day: re-check every client's Pages (new Pages, lost access, Meta vs CRM counts).
  const oldest = Math.min(...pages.map((p: any) => new Date(p.checked_at).getTime()));
  let rechecked = false;
  if (lookbackMs === CLIENT_LOOKBACK_MS && Date.now() - oldest > 24 * 3600e3 && Date.now() - started < 30e3) { await clientCheck(admin); rechecked = true; }
  console.log(`client meta leads: ${saved} new of ${seen} seen, ${errors} errors`);
  return { saved, seen, errors, rechecked, cut };
}


// ---- Conversions API for CRM (sql/175) ----
const metaToken = () => Deno.env.get("META_SYSTEM_USER_TOKEN") || "";

// Find the client's dataset (pixel) on their ad account, or make one. Saves it on the client.
async function capiSetup(admin: any, clientId: string) {
  const token = metaToken();
  if (!token) return { error: "The Meta token isn't set up on the server." };
  const { data: c } = await admin.from("clients").select("id, name, meta_ad_account_id, meta_dataset_id").eq("id", clientId).maybeSingle();
  if (!c) return { error: "Client not found." };
  try {
    if (c.meta_dataset_id) {
      const d = await graph(String(c.meta_dataset_id).replace(/\D/g, ""), { fields: "id,name" }, token);
      return { dataset_id: String(d.id), name: d.name || null, made: false, checked: true };
    }
    const act = String(c.meta_ad_account_id || "").replace(/\D/g, "");
    if (!act) return { error: "Add their Meta ad account ID first." };
    const have = await graph(`act_${act}/adspixels`, { fields: "id,name" }, token);
    let d = Array.isArray(have?.data) && have.data.length ? have.data[0] : null;
    let made = false;
    if (!d) {
      const q = new URLSearchParams({ name: `${String(c.name || "Client").slice(0, 60)} - leads`, access_token: token });
      const res = await fetch(`${GRAPH}/act_${act}/adspixels`, { method: "POST", body: q });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.error) throw new Error(plainMetaError(body?.error, res.status));
      d = { id: body.id, name: `${c.name} - leads` };
      made = true;
    }
    await admin.from("clients").update({ meta_dataset_id: String(d.id), updated_at: new Date().toISOString() }).eq("id", c.id);
    return { dataset_id: String(d.id), name: d.name || null, made };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

// Every current client with a Meta ad account: find or make their dataset (manual workflow run setup_capi=yes).
async function capiSetupAll(admin: any) {
  const { data: cs } = await admin.from("clients").select("id, stage, is_test, meta_ad_account_id")
    .not("meta_ad_account_id", "is", null).neq("meta_ad_account_id", "");
  const out = { clients: 0, found: 0, made: 0, checked: 0, failed: 0, why: {} as Record<string, number> };
  for (const c of cs || []) {
    if (c.is_test || ["churned", "archived"].includes(String(c.stage || ""))) continue;
    out.clients++;
    const r: any = await capiSetup(admin, c.id);
    if (r.error) {
      out.failed++;
      const why = String(r.error).replace(/\d{5,}/g, "#").slice(0, 120);   // no ids in public logs
      out.why[why] = (out.why[why] || 0) + 1;
    } else if (r.checked) out.checked++;
    else if (r.made) out.made++;
    else out.found++;
  }
  return out;
}

// Send waiting events (oldest first) for every client with a dataset.
async function capiSend(admin: any) {
  const token = metaToken();
  if (!token) return { error: "no token" };
  const started = Date.now();
  const out = { sent: 0, received: 0, failed: 0, skipped: 0, clients: 0, errors: 0 };   // received = Meta's own count
  const { data: clients } = await admin.from("clients").select("id, meta_dataset_id").not("meta_dataset_id", "is", null).neq("meta_dataset_id", "");
  // Too old for Meta, whether or not the client has a dataset yet.
  const cut = new Date(Date.now() - 7 * 86400e3 + 3600e3).toISOString();
  const { data: old } = await admin.from("meta_crm_events").update({ status: "skipped", error: "Over 7 days old" }).eq("status", "waiting").lt("event_time", cut).select("id");
  out.skipped += (old || []).length;
  for (const c of clients || []) {
    if (Date.now() - started > RUN_BUDGET_MS) break;
    const dataset = String(c.meta_dataset_id).replace(/\D/g, "");
    if (!dataset) continue;
    const { data: evs } = await admin.from("meta_crm_events").select("id, lead_id, meta_lead_id, stage, event_name, event_time, value, tries")
      .eq("client_id", c.id).eq("status", "waiting").order("event_time").limit(500);
    if (!evs?.length) continue;
    out.clients++;
    const leadIds = [...new Set(evs.map((e: any) => e.lead_id))];
    const leads = new Map<string, any>();
    for (let i = 0; i < leadIds.length; i += 100) {
      const { data } = await admin.from("client_leads").select("id, phone, email, name, city, lead_created_at, created_at").in("id", leadIds.slice(i, i + 100));
      for (const l of data || []) leads.set(l.id, l);
    }
    for (let i = 0; i < evs.length; i += BATCH) {
      const batch = evs.slice(i, i + BATCH).filter((e: any) => !tooOld(e as CrmEvent));
      if (!batch.length) continue;
      const data = await Promise.all(batch.map((e: any) => buildEvent(e as CrmEvent, leads.get(e.lead_id))));
      const res = await fetch(`${GRAPH}/${dataset}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: eventsBody(data, token),
      });
      const body = await res.json().catch(() => ({}));
      const ids = batch.map((e: any) => e.id);
      if (res.ok && !body?.error) {
        await admin.from("meta_crm_events").update({ status: "sent", sent_at: new Date().toISOString(), error: null }).in("id", ids);
        out.sent += ids.length;
        out.received += Number(body?.events_received) || 0;
      } else {
        out.errors++;
        const msg = plainMetaError(body?.error, res.status);
        for (const e of batch) {
          const tries = (e.tries || 0) + 1;
          await admin.from("meta_crm_events").update({ tries, error: msg, status: tries >= MAX_TRIES ? "failed" : "waiting" }).eq("id", e.id);
          if (tries >= MAX_TRIES) out.failed++;
        }
      }
    }
  }
  return out;
}

// Facebook lead IDs for leads that came in through GHL (or were typed in), so their
// stages reach Meta too (sql/176; Rocky, 11 Dec 2026). For each client with a Page we
// can read: every form lead Meta still hands over (the last 90 days), matched by phone /
// email to their leads with no Facebook lead ID, within 7 days of each other
// (pickLinks). Saving the ID queues the lead's events (sql/176's trigger). dry: count
// only. One client at a time from offset; next_offset says where to carry on.
// The report has client names and counts only (the workflow encrypts it).
async function capiLink(admin: any, dry: boolean, offset: number) {
  const t = token();
  if (!t) return { error: "The Meta token isn't set up on the CRM yet." };
  const started = Date.now();
  const [{ data: pages }, { data: clients }] = await Promise.all([
    admin.from("client_meta_pages").select("client_id, page_id").eq("can_read", true).neq("page_id", ""),
    admin.from("clients").select("id, name, stage, is_test"),
  ]);
  const byId = new Map((clients || []).map((c: any) => [c.id, c]));
  const byClient = new Map<string, string[]>();
  for (const p of pages || []) {
    const c: any = byId.get(p.client_id);
    if (!c || c.is_test || ["churned", "archived"].includes(String(c.stage || ""))) continue;
    byClient.set(p.client_id, [...(byClient.get(p.client_id) || []), p.page_id]);
  }
  const todo = [...byClient].sort((a, b) => a[0].localeCompare(b[0]));
  const mine = await pageList(t);
  const since = Math.floor((started - 90 * 86400e3) / 1000);
  const from = new Date(started - 100 * 86400e3).toISOString();
  const report: any[] = [];
  let next: number | null = null;
  for (let i = Math.max(0, offset); i < todo.length; i++) {
    if (i > offset && Date.now() - started > 60e3) { next = i; break; }
    const [clientId, pageIds] = todo[i];
    const row: any = { client: (byId.get(clientId) as any)?.name };
    try {
      const metaLeads: MetaLead[] = [];
      for (const pid of pageIds) {
        const pt = mine.find(m => m.id === pid)?.token || t;
        const forms = await graphAll(`${pid}/leadgen_forms`, { fields: "id,name", limit: "100" }, pt, 3);
        for (const f of forms) {
          const leads = await graphAll(`${f.id}/leads`, { fields: "id,created_time,field_data", limit: "100",
            filtering: JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: since }]) }, pt, 30);
          for (const l of leads) { const r = leadRow(l, pid, f.name); metaLeads.push({ id: r.meta_lead_id, phone: r.phone, email: r.email, created_at: r.created_at }); }
        }
      }
      const rows: any[] = [];
      for (let k = 0; k < 20000; k += 1000) {
        const { data, error } = await admin.from("client_leads").select("id, external_lead_id, meta_lead_id, phone, email, lead_created_at, created_at, source")
          .eq("client_id", clientId).or(`lead_created_at.gte.${from},and(lead_created_at.is.null,created_at.gte.${from})`).order("created_at").range(k, k + 999);
        if (error) throw new Error(error.message);
        rows.push(...(data || []));
        if ((data || []).length < 1000) break;
      }
      const links = pickLinks(rows, metaLeads);
      const noId = rows.filter((r) => !/^meta:/.test(String(r.external_lead_id || "")) && !r.meta_lead_id);
      Object.assign(row, { meta_leads_90d: metaLeads.length, app_leads_100d: rows.length, without_facebook_id: noId.length, to_link: links.length });
      if (!dry) {
        let linked = 0, failed = 0;
        for (let k = 0; k < links.length; k += 8) {
          await Promise.all(links.slice(k, k + 8).map(async (x) => {
            const { error } = await admin.from("client_leads").update({ meta_lead_id: x.meta_lead_id }).eq("id", x.id).is("meta_lead_id", null);
            if (error) failed++; else linked++;
          }));
        }
        Object.assign(row, { linked, failed });
      }
    } catch (e) {
      row.error = String((e as any)?.message || e).slice(0, 200);
    }
    report.push(row);
  }
  const sum = (k: string) => report.reduce((n, r) => n + (Number(r[k]) || 0), 0);
  console.log(`capi link (${dry ? "dry run" : "for real"}): ${report.length} clients, ${sum("to_link")} to link, ${sum("linked")} linked`);
  return { dry, clients: todo.length, offset, next_offset: next,
    totals: { meta_leads_90d: sum("meta_leads_90d"), without_facebook_id: sum("without_facebook_id"), to_link: sum("to_link"), linked: sum("linked"), failed: sum("failed"), errors: report.filter((r) => r.error).length },
    report };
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
    const { data: secret } = await admin.from("app_secrets").select("value").eq("name", "inbound_cron_secret").maybeSingle();
    if (!secret?.value || secret.value !== cronHeader) return json({ error: "Unauthorized." }, 401);
    let cb: any = {};
    try { cb = (await req.json()) ?? {}; } catch { cb = {}; }
    if (cb.action === "client_check") return json(await clientCheck(admin));
    if (cb.action === "client_leads") return json(await clientLeadsSync(admin));
    if (cb.action === "capi_send") return json(await capiSend(admin));
    if (cb.action === "capi_setup_all") return json(await capiSetupAll(admin));
    if (cb.action === "capi_link") return json(await capiLink(admin, cb.dry !== false, Math.max(0, Number(cb.offset) || 0)));
    if (cb.action === "client_catchup") {
      const days = Math.min(45, Math.max(1, Number(cb.days) || 30));
      return json(await clientLeadsSync(admin, days * 86400e3));
    }
    return json(await syncLeads(admin));
  }

  // The team only (full access; Lead Follow Up only logins and client logins are refused).
  const authed = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false }, global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
  const { data: userData } = await authed.auth.getUser();
  const email = userData?.user?.email;
  if (!email) return json({ error: "Unauthorized." }, 401);
  const { data: allowed } = await admin.from("allowlist").select("email, access").ilike("email", email).maybeSingle();
  if (!allowed || (allowed.access && allowed.access !== "full")) return json({ error: "Unauthorized." }, 401);
  let body: any = {};
  try { body = (await req.json()) ?? {}; } catch { body = {}; }
  if (body.action === "pages") return json(await listPages(admin));
  if (body.action === "pick") {
    const ids = (Array.isArray(body.page_ids) ? body.page_ids : []).map((x: unknown) => String(x)).filter((x: string) => /^\d{5,25}$/.test(x)).slice(0, 5);
    await setStatus(admin, { page_ids: ids, cursor_at: null, last_error: null });
    return json(ids.length ? await syncLeads(admin) : { picked: 0 });
  }
  if (body.action === "sync") return json(await syncLeads(admin));
  if (body.action === "client_check") {
    // With a client_id: just that client (the onboarding checklist's check), else every client.
    const one = body.client_id == null ? "" : String(body.client_id);
    if (one && !/^[0-9a-f-]{36}$/i.test(one)) return json({ error: "Pick a client." }, 400);
    return json(await clientCheck(admin, one || undefined));
  }
  if (body.action === "client_leads") return json(await clientLeadsSync(admin));
  if (body.action === "capi_setup") {
    const id = String(body.client_id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Pick a client." }, 400);
    return json(await capiSetup(admin, id));
  }
  if (body.action === "capi_send") return json(await capiSend(admin));
  return json({ error: "Unknown action." }, 400);
});
