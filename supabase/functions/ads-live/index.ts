// Edge Function: ads-live (Rocky, 30 Nov 2026)
// Keeps every client's Meta ad numbers fresh for Ads → Meta in the CRM.
//
//   Scheduled (sql/138 pg_cron, every 30 minutes): header x-cron-secret matches
//     app_secrets.ads_live_cron_secret -> { action: "meta_sync" } syncs every
//     client with a Meta ad account, least recently synced first, while time lasts.
//   Signed-in full-access team member:
//     { action: "meta_sync" }               the same, now ("Sync now")
//     { action: "meta_sync", client_id }    one client now
//
// Per client (META_SYSTEM_USER_TOKEN, read only): account time zone, 60 days of
// daily account numbers -> meta_daily, and account / campaign / ad numbers for
// the last 7 and 30 days (today included) -> meta_objects. Google numbers come
// in from a Google Ads script straight into submit_google_ads() (sql/138).
// After each client: live ads whose cost per lead has suddenly jumped (adSpikes) are saved in
// ad_alerts (one open alert per ad; numbers kept current; closed by themselves once the ad is paused
// or back to normal). They're only flagged in the CRM (Today + the Meta page) - no texts
// (Rocky, 30 Nov 2026: "dont give me texts about it but just flag it in the CRM").
// Logs carry counts only.

import { createClient } from "npm:@supabase/supabase-js@2";
import { adSpikes, dailyRow, dayIn, metaRetryable, metaTooBig, objectRow, plainMetaError, windows, type AdRow, type Spike } from "./logic.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });

const GRAPH = "https://graph.facebook.com/v21.0";
const RUN_BUDGET_MS = 110e3;
// Clients at once, and Meta requests at once per client. It used to be 3 clients x all 10 requests
// together (30 heavy insights requests in flight), and Meta started answering "Service temporarily
// unavailable" for every client (Rocky, 14 Dec 2026) - so fewer at once, smaller pages, and a second
// and third try when Meta says it's only temporary.
const AT_ONCE = 2;
const CALLS_AT_ONCE = 3;
const RETRY_WAITS = [2500, 7000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class MetaError extends Error {
  raw: any; status: number;
  constructor(raw: any, status: number) { super(plainMetaError(raw, status)); this.raw = raw; this.status = status; }
}
// One Meta request, asked again (twice, waiting a little longer each time) when Meta says it's temporary.
async function metaGet(url: string) {
  for (let t = 0; ; t++) {
    let res: Response, body: any;
    try {
      res = await fetch(url);
      body = await res.json().catch(() => ({}));
    } catch (_e) {
      if (t < RETRY_WAITS.length) { await sleep(RETRY_WAITS[t]); continue; }
      throw new MetaError(null, 503);
    }
    if (res.ok && !body?.error) return body;
    if (t < RETRY_WAITS.length && metaRetryable(body?.error, res.status)) { await sleep(RETRY_WAITS[t]); continue; }
    throw new MetaError(body?.error ?? null, res.status);
  }
}
const graphUrl = (path: string, params: Record<string, string>, token: string) =>
  `${GRAPH}/${path}?${new URLSearchParams({ ...params, access_token: token })}`;
async function graph(path: string, params: Record<string, string>, token: string) {
  return await metaGet(graphUrl(path, params, token));
}
// Every page of a list. When Meta says we asked for too much, it starts again with pages half the size.
async function graphAll(path: string, params: Record<string, string>, token: string, maxPages = 10): Promise<any[]> {
  try {
    const out: any[] = [];
    let body = await graph(path, params, token);
    for (let i = 0; i < maxPages; i++) {
      out.push(...(Array.isArray(body?.data) ? body.data : []));
      const next = body?.paging?.next;
      if (!next) break;
      body = await metaGet(next);
    }
    return out;
  } catch (e) {
    const lim = Number(params.limit || 25);
    if (e instanceof MetaError && metaTooBig(e.raw) && lim > 25) {
      const half = Math.max(25, Math.floor(lim / 2));
      return await graphAll(path, { ...params, limit: String(half) }, token, Math.ceil(maxPages * lim / half));
    }
    throw e;
  }
}
// Run jobs with at most `n` going at once, results in order.
async function pool<T>(jobs: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  const run = async () => { while (next < jobs.length) { const k = next++; out[k] = await jobs[k](); } };
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, run));
  return out;
}
const actOf = (id: string) => (String(id).startsWith("act_") ? String(id) : `act_${String(id).replace(/\D/g, "")}`);
const NUMS = "spend,impressions,reach,frequency,clicks,inline_link_clicks,actions";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const URL_ = Deno.env.get("SUPABASE_URL")!, SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
  const META = Deno.env.get("META_SYSTEM_USER_TOKEN") || "";
  const admin = createClient(URL_, SERVICE, { auth: { persistSession: false } });
  let body: any = {};
  try { body = (await req.json()) ?? {}; } catch { body = {}; }

  // Who's calling: the cron, or a full-access team member.
  const cronHeader = req.headers.get("x-cron-secret") || "";
  if (cronHeader) {
    const { data: s } = await admin.from("app_secrets").select("value").eq("name", "ads_live_cron_secret").maybeSingle();
    if (!s?.value || s.value !== cronHeader) return json({ error: "Unauthorized." }, 401);
  } else {
    const authed = createClient(URL_, ANON, { auth: { persistSession: false }, global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: u } = await authed.auth.getUser();
    const email = u?.user?.email;
    if (!email) return json({ error: "Unauthorized." }, 401);
    const { data: allow } = await admin.from("allowlist").select("access").eq("email", email).maybeSingle();
    if (!allow || allow.access === "leads") return json({ error: "Unauthorized." }, 401);
  }

  const action = body.action || "meta_sync";
  if (action !== "meta_sync" && !(action === "meta_probe" && cronHeader)) return json({ error: "Unknown action." }, 400);
  if (action === "meta_probe"){
    if (!META) return json({ error: "The Meta token (META_SYSTEM_USER_TOKEN) isn't set up." }, 400);
    try { return json(await metaProbe(admin, META, Math.min(Math.max(Number(body.n) || 2, 1), 4))); }
    catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 500); }
  }
  if (!META) {
    await admin.from("ads_live_status").update({ last_error: "The Meta token (META_SYSTEM_USER_TOKEN) isn't set up.", updated_at: new Date().toISOString() }).eq("id", "meta");
    return json({ error: "The Meta token (META_SYSTEM_USER_TOKEN) isn't set up." }, 400);
  }
  try {
    return json(await metaSync(admin, META, body.client_id ? String(body.client_id) : null));
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});

async function metaSync(admin: any, token: string, onlyId: string | null) {
  const started = Date.now();
  let q = admin.from("clients").select("id, name, stage, is_test, meta_ad_account_id").not("meta_ad_account_id", "is", null).neq("meta_ad_account_id", "");
  if (onlyId) q = q.eq("id", onlyId);
  const { data: clients, error } = await q;
  if (error) throw new Error(error.message);
  const { data: st } = await admin.from("ads_live_status").select("detail").eq("id", "meta").maybeSingle();
  // Per client: when we last tried (at), what went wrong then (error), and when it last worked (ok_at), so
  // the page can keep showing the last good numbers when Meta has a bad half hour.
  const seen: Record<string, { at?: string; error?: string | null; ok_at?: string | null }> = { ...(st?.detail?.clients || {}) };
  const todo = (clients || [])
    .filter((c: any) => onlyId || (!c.is_test && !["archived", "churned"].includes(c.stage || "")))
    .sort((a: any, b: any) => String(seen[a.id]?.at || "").localeCompare(String(seen[b.id]?.at || "")));

  const { data: sets } = await admin.from("ad_pilot_settings").select("client_id, target_cpl");
  const targets = new Map<string, number>((sets || []).map((r: any) => [String(r.client_id), Number(r.target_cpl) || 0]));
  let synced = 0, failed = 0, i = 0, flagged = 0;
  const worker = async () => {
    while (i < todo.length) {
      if (Date.now() - started > RUN_BUDGET_MS) return;
      const c = todo[i++];
      try {
        const r = await syncClient(admin, token, c.id, c.meta_ad_account_id, targets.get(c.id) || 50);
        flagged += r.flagged;
        const now = new Date().toISOString();
        seen[c.id] = { at: now, error: null, ok_at: now };
        synced++;
      } catch (e) {
        // Before ok_at was kept, a client's last good sync was its "at" when it had no error.
        const prev = seen[c.id] || {}, okAt = prev.ok_at || (prev.at && !prev.error ? prev.at : null);
        seen[c.id] = { at: new Date().toISOString(), error: e instanceof Error ? e.message : String(e), ok_at: okAt };
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, todo.length) }, worker));

  // Forget clients that no longer have an ad account.
  const keep = new Set((clients || []).map((c: any) => c.id));
  if (!onlyId) for (const k of Object.keys(seen)) if (!keep.has(k)) delete seen[k];
  const now = new Date().toISOString();
  const allFailed = synced === 0 && failed > 0;
  await admin.from("ads_live_status").update({
    ...(allFailed ? {} : { last_ok_at: now }),
    last_error: allFailed ? Object.values(seen).find((s) => s.error)?.error || "Every client failed" : null,
    detail: { clients: seen, failed, synced },
    updated_at: now,
  }).eq("id", "meta");
  return { ok: true, clients: todo.length, synced, failed, left: Math.max(0, todo.length - synced - failed), flagged };
}

// The 10 Meta requests for one ad account (pages of 100; Meta pages the rest).
function metaCalls(act: string, today: string, token: string) {
  const w = windows(today);
  const tr = (r: { since: string; until: string }) => JSON.stringify(r);
  const ad3Range = { since: addDaysLocal(today, -2), until: today };
  const ins = (name: string, params: Record<string, string>, pages = 10) => ({ name, path: `${act}/insights`, params, run: () => graphAll(`${act}/insights`, params, token, pages) });
  return [
    ins("daily", { level: "account", time_increment: "1", time_range: tr(w.daily), fields: `date_start,${NUMS}`, limit: "100" }),
    ins("account_7d", { level: "account", time_range: tr(w["7d"]), fields: `account_id,account_name,${NUMS}` }),
    ins("account_30d", { level: "account", time_range: tr(w["30d"]), fields: `account_id,account_name,${NUMS}` }),
    ins("campaign_7d", { level: "campaign", time_range: tr(w["7d"]), fields: `campaign_id,campaign_name,${NUMS}`, limit: "100" }, 10),
    ins("campaign_30d", { level: "campaign", time_range: tr(w["30d"]), fields: `campaign_id,campaign_name,${NUMS}`, limit: "100" }, 10),
    ins("ad_3d", { level: "ad", time_range: tr(ad3Range), fields: `ad_id,ad_name,adset_name,campaign_name,${NUMS}`, limit: "100" }, 25),
    ins("ad_7d", { level: "ad", time_range: tr(w["7d"]), fields: `ad_id,ad_name,adset_name,campaign_name,${NUMS}`, limit: "100" }, 25),
    ins("ad_30d", { level: "ad", time_range: tr(w["30d"]), fields: `ad_id,ad_name,adset_name,campaign_name,${NUMS}`, limit: "100" }, 25),
    { name: "campaigns", path: `${act}/campaigns`, params: { fields: "id,effective_status", limit: "200" }, run: () => graphAll(`${act}/campaigns`, { fields: "id,effective_status", limit: "200" }, token, 5) },
    { name: "ads", path: `${act}/ads`, params: { fields: "id,effective_status", limit: "200" }, run: () => graphAll(`${act}/ads`, { fields: "id,effective_status", limit: "200" }, token, 12) },
  ];
}

// What Meta says to each request, asked once with no second try, for the workflow's check_ads_live=probe
// run (Rocky, 14 Dec 2026: "Its saying cant read any ad accounts diagnose issue and fix"). Changes
// nothing. Clients are numbered, never named, and long numbers in Meta's words are hidden (the logs are
// public). Meta's usage headers say how close we are to its limits.
async function metaProbe(admin: any, token: string, n: number) {
  const hide = (s: unknown) => String(s ?? "").replace(/\d{5,}/g, "#").slice(0, 160);
  const parse = (h: Headers, k: string) => { try { return JSON.parse(h.get(k) || "null"); } catch { return null; } };
  const usage = (h: Headers) => {
    const acc = parse(h, "x-ad-account-usage"), app = parse(h, "x-app-usage"), buc = parse(h, "x-business-use-case-usage");
    return {
      acc: acc ? { pct: acc.acc_id_util_pct, reset_s: acc.reset_time_in_seconds, tier: acc.ads_api_access_tier } : null,
      app: app ? { calls: app.call_count, cpu: app.total_cputime, time: app.total_time } : null,
      buc: buc && typeof buc === "object" ? Object.values(buc).flat().map((x: any) => ({ type: x?.type, calls: x?.call_count, cpu: x?.total_cputime, time: x?.total_time, wait_min: x?.estimated_time_to_regain_access })) : null,
    };
  };
  const once = async (url: string, withUsage = true): Promise<any> => {
    const t0 = Date.now();
    try {
      const res = await fetch(url);
      const body = await res.json().catch(() => ({}));
      const e = body?.error;
      return { ok: res.ok && !e, http: res.status, ms: Date.now() - t0, rows: Array.isArray(body?.data) ? body.data.length : undefined, more: body?.paging?.next ? true : undefined,
        code: e?.code, sub: e?.error_subcode, type: e?.type, transient: e?.is_transient, msg: e ? hide(e.message) : undefined, ...(withUsage ? { usage: usage(res.headers) } : {}) };
    } catch (err) {
      return { ok: false, ms: Date.now() - t0, msg: hide(err instanceof Error ? err.message : err) };
    }
  };
  const tokenCheck = await once(graphUrl("me", { fields: "id" }, token));
  const { data: clients, error } = await admin.from("clients").select("id, stage, is_test, meta_ad_account_id").not("meta_ad_account_id", "is", null).neq("meta_ad_account_id", "");
  if (error) throw new Error(error.message);
  const live = (clients || []).filter((c: any) => !c.is_test && !["archived", "churned"].includes(c.stage || ""));
  // The light request (the account's name + time zone) for every client.
  const light: any[] = [];
  for (const c of live) {
    const r = await once(graphUrl(actOf(c.meta_ad_account_id), { fields: "name,timezone_name" }, token), false);
    light.push({ ok: r.ok, ms: r.ms, code: r.code, sub: r.sub, msg: r.msg });
  }
  // The first n clients: all 10 requests one at a time, the old 500-row page for the heaviest one, then
  // all 10 at once (how the sync used to ask).
  const detail: any[] = [];
  for (const [k, c] of live.slice(0, n).entries()) {
    const act = actOf(c.meta_ad_account_id), calls = metaCalls(act, dayIn("Pacific/Auckland"), token);
    const one: any[] = [];
    for (const call of calls) one.push({ call: call.name, ...(await once(graphUrl(call.path, call.params, token))) });
    const heavy = calls.find((x) => x.name === "ad_30d")!;
    one.push({ call: "ad_30d_limit500", ...(await once(graphUrl(heavy.path, { ...heavy.params, limit: "500" }, token))) });
    const burst = await Promise.all(calls.map(async (call) => ({ call: call.name, ...(await once(graphUrl(call.path, { ...call.params, ...(call.name.startsWith("ad_") ? { limit: "500" } : {}) }, token), false)) })));
    detail.push({ client: k + 1, one_at_a_time: one, all_at_once: burst.map((b) => ({ call: b.call, ok: b.ok, ms: b.ms, code: b.code, msg: b.msg })) });
  }
  return { token: tokenCheck, clients: live.length, light_ok: light.filter((x) => x.ok).length, light, detail };
}

async function syncClient(admin: any, token: string, clientId: string, account: string, target: number) {
  const act = actOf(account);
  const info = await graph(act, { fields: "name,currency,timezone_name" }, token);
  const today = dayIn(info?.timezone_name || "Pacific/Auckland");

  const [daily, acc7, acc30, camp7, camp30, ad3, ad7, ad30, camps, ads] = await pool(metaCalls(act, today, token).map((c) => c.run), CALLS_AT_ONCE);
  const status = new Map<string, string>();
  for (const x of [...camps, ...ads]) status.set(String(x.id), String(x.effective_status || ""));

  const runAt = new Date().toISOString();
  const days = daily.map((r: any) => ({ ...dailyRow(clientId, r), synced_at: runAt })).filter((r: any) => r.day);
  const objects = [
    ...acc7.map((r: any) => objectRow(clientId, "account", "7d", { ...r, account_id: act })),
    ...acc30.map((r: any) => objectRow(clientId, "account", "30d", { ...r, account_id: act })),
    ...camp7.map((r: any) => objectRow(clientId, "campaign", "7d", r, status.get(String(r.campaign_id)))),
    ...camp30.map((r: any) => objectRow(clientId, "campaign", "30d", r, status.get(String(r.campaign_id)))),
    ...ad3.map((r: any) => objectRow(clientId, "ad", "3d", r, status.get(String(r.ad_id)))),
    ...ad7.map((r: any) => objectRow(clientId, "ad", "7d", r, status.get(String(r.ad_id)))),
    ...ad30.map((r: any) => objectRow(clientId, "ad", "30d", r, status.get(String(r.ad_id)))),
  ].filter((r) => r.object_id).map((r) => ({ ...r, synced_at: runAt }));

  if (days.length) {
    const { error } = await admin.from("meta_daily").upsert(days, { onConflict: "client_id,day" });
    if (error) throw new Error(error.message);
  }
  for (let k = 0; k < objects.length; k += 500) {
    const { error } = await admin.from("meta_objects").upsert(objects.slice(k, k + 500), { onConflict: "client_id,level,object_id,period" });
    if (error) throw new Error(error.message);
  }
  // Anything not in this run (an ad with no delivery in the window any more) goes.
  await admin.from("meta_objects").delete().eq("client_id", clientId).lt("synced_at", runAt);
  const pick = (per: string): AdRow[] => objects.filter((o) => o.level === "ad" && o.period === per)
    .map((o) => ({ object_id: o.object_id, name: o.name, campaign: o.campaign, status: o.status, spend: o.spend, leads: o.leads }));
  const flagged = await saveSpikes(admin, clientId, adSpikes({ "3d": pick("3d"), "7d": pick("7d"), "30d": pick("30d") }, target), new Set(pick("30d").filter((a) => a.status === "ACTIVE").map((a) => a.object_id)));
  return { days: days.length, objects: objects.length, flagged };
}

function addDaysLocal(day: string, k: number) {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + k);
  return d.toISOString().slice(0, 10);
}

// Keep one open alert per ad, up to date. A new one isn't made for an ad the team dealt with in the
// last 7 days unless it's got a lot worse (1.5x the ratio they saw). Open ones whose ad is paused or
// back to normal close themselves.
async function saveSpikes(admin: any, clientId: string, spikes: Spike[], liveAds: Set<string>) {
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const { data: rows, error } = await admin.from("ad_alerts").select("id, ad_id, ratio, done_at")
    .eq("client_id", clientId).or(`done_at.is.null,done_at.gte.${since}`);
  if (error) return 0; // table not there yet
  const now = new Date().toISOString();
  let made = 0;
  for (const s of spikes) {
    const open = (rows || []).find((r: any) => r.ad_id === s.ad_id && !r.done_at);
    const fields = { ad_name: s.ad_name, campaign: s.campaign, kind: s.kind, win: s.win, recent_spend: s.recent_spend, recent_leads: s.recent_leads,
      recent_cpl: s.recent_cpl, base_cpl: s.base_cpl, ratio: s.ratio, updated_at: now };
    if (open) { await admin.from("ad_alerts").update(fields).eq("id", open.id); continue; }
    const dealt = (rows || []).filter((r: any) => r.ad_id === s.ad_id && r.done_at).sort((a: any, b: any) => Number(b.ratio) - Number(a.ratio))[0];
    if (dealt && s.ratio < Number(dealt.ratio) * 1.5) continue;
    const { error: e } = await admin.from("ad_alerts").insert({ client_id: clientId, ad_id: s.ad_id, ...fields });
    if (!e) made++;
  }
  const still = new Set(spikes.map((s) => s.ad_id));
  for (const r of (rows || []).filter((r: any) => !r.done_at && !still.has(r.ad_id))) {
    await admin.from("ad_alerts").update({ done_at: now, done_by: liveAds.has(r.ad_id) ? "Back to normal" : "Ad paused", updated_at: now }).eq("id", r.id);
  }
  return made;
}
