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
// or back to normal), and new ones are texted to Rocky (trade_settings.alert_phone, unless
// ad_alerts_on is off) between 7am and 9pm NZ, all in one text per run.
// Logs carry counts only.

import { createClient } from "npm:@supabase/supabase-js@2";
import { adSpikes, dailyRow, dayIn, objectRow, plainMetaError, spikeText, windows, type AdRow, type Spike } from "./logic.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });

const GRAPH = "https://graph.facebook.com/v21.0";
const RUN_BUDGET_MS = 110e3;
const AT_ONCE = 3;

async function graph(path: string, params: Record<string, string>, token: string) {
  const q = new URLSearchParams({ ...params, access_token: token });
  const res = await fetch(`${GRAPH}/${path}?${q}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.error) throw new Error(plainMetaError(body?.error, res.status));
  return body;
}
async function graphAll(path: string, params: Record<string, string>, token: string, maxPages = 10) {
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
  if (action !== "meta_sync") return json({ error: "Unknown action." }, 400);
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
  const seen: Record<string, { at?: string; error?: string | null }> = { ...(st?.detail?.clients || {}) };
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
        seen[c.id] = { at: new Date().toISOString(), error: null };
        synced++;
      } catch (e) {
        seen[c.id] = { at: new Date().toISOString(), error: e instanceof Error ? e.message : String(e) };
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
  let texted = 0;
  try { texted = await textNewSpikes(admin, new Map((clients || []).map((c: any) => [c.id, c.name]))); } catch (_e) { /* the alerts are still on Today */ }
  return { ok: true, clients: todo.length, synced, failed, left: Math.max(0, todo.length - synced - failed), flagged, texted };
}

async function syncClient(admin: any, token: string, clientId: string, account: string, target: number) {
  const act = actOf(account);
  const info = await graph(act, { fields: "name,currency,timezone_name" }, token);
  const today = dayIn(info?.timezone_name || "Pacific/Auckland");
  const w = windows(today);
  const tr = (r: { since: string; until: string }) => JSON.stringify(r);

  const ad3Range = { since: addDaysLocal(today, -2), until: today };
  const [daily, acc7, acc30, camp7, camp30, ad3, ad7, ad30, camps, ads] = await Promise.all([
    graphAll(`${act}/insights`, { level: "account", time_increment: "1", time_range: tr(w.daily), fields: `date_start,${NUMS}`, limit: "100" }, token),
    graphAll(`${act}/insights`, { level: "account", time_range: tr(w["7d"]), fields: `account_id,account_name,${NUMS}` }, token),
    graphAll(`${act}/insights`, { level: "account", time_range: tr(w["30d"]), fields: `account_id,account_name,${NUMS}` }, token),
    graphAll(`${act}/insights`, { level: "campaign", time_range: tr(w["7d"]), fields: `campaign_id,campaign_name,${NUMS}`, limit: "200" }, token),
    graphAll(`${act}/insights`, { level: "campaign", time_range: tr(w["30d"]), fields: `campaign_id,campaign_name,${NUMS}`, limit: "200" }, token),
    graphAll(`${act}/insights`, { level: "ad", time_range: tr(ad3Range), fields: `ad_id,ad_name,adset_name,campaign_name,${NUMS}`, limit: "500" }, token),
    graphAll(`${act}/insights`, { level: "ad", time_range: tr(w["7d"]), fields: `ad_id,ad_name,adset_name,campaign_name,${NUMS}`, limit: "500" }, token),
    graphAll(`${act}/insights`, { level: "ad", time_range: tr(w["30d"]), fields: `ad_id,ad_name,adset_name,campaign_name,${NUMS}`, limit: "500" }, token),
    graphAll(`${act}/campaigns`, { fields: "id,effective_status", limit: "200" }, token, 5),
    graphAll(`${act}/ads`, { fields: "id,effective_status", limit: "500" }, token, 5),
  ]);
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

// New alerts go to Rocky's phone in one text, 7am-9pm NZ (ones from overnight go in the morning).
async function textNewSpikes(admin: any, names: Map<string, string>) {
  const hour = Number(new Intl.DateTimeFormat("en-NZ", { timeZone: "Pacific/Auckland", hour: "numeric", hourCycle: "h23" }).format(new Date()));
  if (hour < 7 || hour >= 21) return 0;
  const { data: ts } = await admin.from("trade_settings").select("alert_phone, ad_alerts_on").eq("id", 1).maybeSingle();
  if (!ts?.alert_phone || ts.ad_alerts_on === false) return 0;
  const { data: open } = await admin.from("ad_alerts").select("*").is("texted_at", null).is("done_at", null).order("ratio", { ascending: false }).limit(20);
  if (!open?.length) return 0;
  const body = spikeText(open.map((a: any) => ({ client: String(names.get(a.client_id) || "A client").replace(/\s+(ltd|limited)\.?$/i, ""), s: a as Spike })), "https://rocky-toky.github.io/mr-priceless-crm/");
  const { error } = await admin.from("trade_alerts").insert({ to_phone: ts.alert_phone, body });
  if (error) return 0;
  await admin.from("ad_alerts").update({ texted_at: new Date().toISOString() }).in("id", open.map((a: any) => a.id));
  try { await admin.rpc("portal_kick"); } catch (_e) { /* the 5-minute tick sends it */ }
  return open.length;
}
