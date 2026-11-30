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
// Logs carry counts only.

import { createClient } from "npm:@supabase/supabase-js@2";
import { dailyRow, dayIn, objectRow, plainMetaError, windows } from "./logic.ts";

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
  let q = admin.from("clients").select("id, stage, is_test, meta_ad_account_id").not("meta_ad_account_id", "is", null).neq("meta_ad_account_id", "");
  if (onlyId) q = q.eq("id", onlyId);
  const { data: clients, error } = await q;
  if (error) throw new Error(error.message);
  const { data: st } = await admin.from("ads_live_status").select("detail").eq("id", "meta").maybeSingle();
  const seen: Record<string, { at?: string; error?: string | null }> = { ...(st?.detail?.clients || {}) };
  const todo = (clients || [])
    .filter((c: any) => onlyId || (!c.is_test && !["archived", "churned"].includes(c.stage || "")))
    .sort((a: any, b: any) => String(seen[a.id]?.at || "").localeCompare(String(seen[b.id]?.at || "")));

  let synced = 0, failed = 0, i = 0;
  const worker = async () => {
    while (i < todo.length) {
      if (Date.now() - started > RUN_BUDGET_MS) return;
      const c = todo[i++];
      try {
        await syncClient(admin, token, c.id, c.meta_ad_account_id);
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
  return { ok: true, clients: todo.length, synced, failed, left: Math.max(0, todo.length - synced - failed) };
}

async function syncClient(admin: any, token: string, clientId: string, account: string) {
  const act = actOf(account);
  const info = await graph(act, { fields: "name,currency,timezone_name" }, token);
  const today = dayIn(info?.timezone_name || "Pacific/Auckland");
  const w = windows(today);
  const tr = (r: { since: string; until: string }) => JSON.stringify(r);

  const [daily, acc7, acc30, camp7, camp30, ad7, ad30, camps, ads] = await Promise.all([
    graphAll(`${act}/insights`, { level: "account", time_increment: "1", time_range: tr(w.daily), fields: `date_start,${NUMS}`, limit: "100" }, token),
    graphAll(`${act}/insights`, { level: "account", time_range: tr(w["7d"]), fields: `account_id,account_name,${NUMS}` }, token),
    graphAll(`${act}/insights`, { level: "account", time_range: tr(w["30d"]), fields: `account_id,account_name,${NUMS}` }, token),
    graphAll(`${act}/insights`, { level: "campaign", time_range: tr(w["7d"]), fields: `campaign_id,campaign_name,${NUMS}`, limit: "200" }, token),
    graphAll(`${act}/insights`, { level: "campaign", time_range: tr(w["30d"]), fields: `campaign_id,campaign_name,${NUMS}`, limit: "200" }, token),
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
  return { days: days.length, objects: objects.length };
}
