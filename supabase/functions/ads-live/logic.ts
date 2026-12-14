// Pure helpers for ads-live (no network), tested by logic_test.ts.

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

// Meta reports a lead under a few action types; "lead" already adds up on- and
// off-Facebook leads, so it wins, then the instant-form one, then the pixel one.
const LEAD_TYPES = ["lead", "onsite_conversion.lead_grouped", "offsite_conversion.fb_pixel_lead"];
export function leadsFrom(actions: unknown): number {
  if (!Array.isArray(actions)) return 0;
  for (const t of LEAD_TYPES) {
    const a = actions.find((x: any) => x?.action_type === t);
    if (a) return n((a as any).value);
  }
  return 0;
}

// A date as YYYY-MM-DD in a time zone (the ad account's), so "today" matches Meta's day.
export function dayIn(tz: string, d = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "Pacific/Auckland", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}
export function addDays(day: string, k: number): string {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + k);
  return d.toISOString().slice(0, 10);
}
// The windows we read: 7 and 30 days up to and including today, plus 60 days of daily rows.
export function windows(today: string) {
  return {
    daily: { since: addDays(today, -59), until: today },
    "7d": { since: addDays(today, -6), until: today },
    "30d": { since: addDays(today, -29), until: today },
  };
}

export type Totals = {
  spend: number; impressions: number; reach: number | null; frequency: number | null;
  clicks: number; link_clicks: number; leads: number;
};
export function totalsFrom(row: any): Totals {
  const reach = row?.reach != null ? Math.round(n(row.reach)) : null;
  const impressions = Math.round(n(row?.impressions));
  return {
    spend: Math.round(n(row?.spend) * 100) / 100,
    impressions,
    reach,
    frequency: row?.frequency != null ? Math.round(n(row.frequency) * 100) / 100 : (reach ? Math.round(impressions / reach * 100) / 100 : null),
    clicks: Math.round(n(row?.clicks)),
    link_clicks: Math.round(n(row?.inline_link_clicks)),
    leads: n(leadsFrom(row?.actions)),
  };
}

// One account-level daily insight row -> a meta_daily row.
export function dailyRow(clientId: string, row: any) {
  const t = totalsFrom(row);
  return { client_id: clientId, day: String(row?.date_start || "").slice(0, 10), spend: t.spend, impressions: t.impressions, reach: t.reach, clicks: t.clicks, link_clicks: t.link_clicks, leads: t.leads };
}

// A campaign / ad / account insight row -> a meta_objects row.
export function objectRow(clientId: string, level: "account" | "campaign" | "ad", period: "3d" | "7d" | "30d", row: any, status?: string | null) {
  const t = totalsFrom(row);
  const id = level === "ad" ? row?.ad_id : level === "campaign" ? row?.campaign_id : row?.account_id;
  const name = level === "ad" ? row?.ad_name : level === "campaign" ? row?.campaign_name : row?.account_name;
  return {
    client_id: clientId, level, object_id: String(id || ""), period,
    name: name ? String(name).slice(0, 300) : null,
    campaign: row?.campaign_name ? String(row.campaign_name).slice(0, 200) : null,
    adset: row?.adset_name ? String(row.adset_name).slice(0, 200) : null,
    status: status ?? null,
    ...t,
  };
}

// Plain words for Meta's errors (the page shows them).
// Meta errors worth asking again in a moment (Rocky, 14 Dec 2026: every client showed "Service
// temporarily unavailable"): code 2 (temporarily unavailable), code 1 (unknown error), anything Meta
// marks is_transient, and its own 5xx answers without an error body. Not "too much data" (that's
// asked again with smaller pages, metaTooBig) and not rate limits (asking again only makes it worse).
export function metaRetryable(e: any, status: number): boolean {
  if (metaTooBig(e)) return false;
  const code = Number(e?.code);
  return e?.is_transient === true || code === 1 || code === 2 || (!e && status >= 500);
}
export function metaTooBig(e: any): boolean {
  return /reduce the amount of data/i.test(String(e?.message || ""));
}
// Errors that are Meta having a moment, not anything wrong with the client's account. The CRM
// (axBusyErr in app.js) uses the same words - keep them in step.
export const META_BUSY = "Meta didn't answer in time - it tries again every 30 minutes.";
export function plainMetaError(e: any, status: number): string {
  const msg = String(e?.message || `Meta returned ${status}`);
  const code = Number(e?.code);
  if (code === 190) return "The Meta token has expired or been changed - make a new one.";
  if (metaTooBig(e)) return "Meta said we asked for too much at once - it tries again with smaller pages on the next run.";
  if (code === 1 || code === 2 || e?.is_transient === true || (!e && status >= 500)) return META_BUSY;
  if (code === 17 || code === 4 || code === 613 || code === 80004) return "Meta says we're asking too often - it'll catch up on the next run.";
  if (code === 100 && /does not exist|cannot be loaded|missing permissions/i.test(msg)) return "Can't open this ad account - check the ad account ID and that it's shared with our Meta system user.";
  if (code === 200 || code === 10 || /permission/i.test(msg)) return "Our Meta connection can't read this ad account - share it with our Meta system user.";
  return msg.slice(0, 200);
}

// ── Ads whose cost per lead has suddenly jumped (Rocky, 30 Nov 2026: "BB Build's CPL on a certain
// video has climbed like crazy - this kind of shit needs to be flagged asap"). The same rule runs in
// the CRM (axAdSpikes in app.js) - keep them in step.
// A live ad is flagged when, over the last 3 or 7 days, either
//   - its cost per lead is at least 1.8x what it was before that (the rest of the 30 days, which needs
//     3+ leads to be a fair comparison) and at least 80% of the client's target, or
//   - it has had no leads while spending at least 2 of its old cost per lead (and $25+).
export const SPIKE = { mult: 1.8, minBaseLeads: 3, noLeadMult: 2, minSpend: 25, targetShare: 0.8 };
export type AdRow = { object_id: string; name?: string | null; campaign?: string | null; status?: string | null; spend: number; leads: number };
export type Spike = {
  ad_id: string; ad_name: string; campaign: string | null; kind: "cpl_up" | "no_leads"; win: "3d" | "7d";
  recent_spend: number; recent_leads: number; recent_cpl: number | null; base_cpl: number; ratio: number;
};
export function adSpikes(by: { "3d": AdRow[]; "7d": AdRow[]; "30d": AdRow[] }, target: number): Spike[] {
  const m30 = new Map(by["30d"].map((a) => [a.object_id, a]));
  const out = new Map<string, Spike>();
  for (const win of ["3d", "7d"] as const) {
    for (const r of by[win]) {
      const all = m30.get(r.object_id);
      if (!all || (all.status && all.status !== "ACTIVE") || out.has(r.object_id)) continue;
      const baseSpend = Math.max(0, (all.spend || 0) - (r.spend || 0)), baseLeads = Math.max(0, (all.leads || 0) - (r.leads || 0));
      if (baseLeads < SPIKE.minBaseLeads || baseSpend <= 0) continue;
      const base = baseSpend / baseLeads, spend = r.spend || 0, leads = r.leads || 0;
      let s: Spike | null = null;
      if (leads > 0) {
        const cpl = spend / leads;
        if (spend >= Math.max(SPIKE.minSpend, base) && cpl >= base * SPIKE.mult && cpl >= target * SPIKE.targetShare) {
          s = { ad_id: r.object_id, ad_name: String(r.name || all.name || "An ad"), campaign: all.campaign ?? null, kind: "cpl_up", win, recent_spend: round2(spend), recent_leads: leads, recent_cpl: round2(cpl), base_cpl: round2(base), ratio: round2(cpl / base) };
        }
      } else if (spend >= Math.max(SPIKE.minSpend, base * SPIKE.noLeadMult)) {
        s = { ad_id: r.object_id, ad_name: String(r.name || all.name || "An ad"), campaign: all.campaign ?? null, kind: "no_leads", win, recent_spend: round2(spend), recent_leads: 0, recent_cpl: null, base_cpl: round2(base), ratio: round2(spend / base) };
      }
      if (s) out.set(r.object_id, s);
    }
  }
  return [...out.values()].sort((a, b) => b.ratio - a.ratio);
}
const round2 = (v: number) => Math.round(v * 100) / 100;
