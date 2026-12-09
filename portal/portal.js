/* Mr Priceless - client portal (portal/).
   A separate, small app for clients: their leads (best ones first, every
   form answer on show, one tap to call or text), a pipeline from new lead to
   job won, their ads and their account with us. It never loads the CRM
   (js/app.js) and never touches a table directly: everything comes through
   the portal_* database functions (sql/112, sql/113), which only hand back
   the signed-in client's own rows and only the fields meant for them.
   Phone alerts: sw.js + portal_save_push; the client-portal function sends them.
   With no Supabase config it runs on made-up demo data (for testing). */
(() => {
"use strict";

const CFG = window.CRM_CONFIG || {};
const IS_CONFIGURED = Boolean(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
// Sales demo (Rocky, 30 Nov 2026): ?demo opens a made-up version of the app
// with example jobs for a trade (?trade=concrete, ?name=Their Business,
// ?place=au) - for showing a prospect what their app looks like. It never
// signs in or touches the database. portal/demo.html shows it in a phone.
const QS = new URLSearchParams(location.search);
const DEMO = QS.has("demo");
const FRAMED = DEMO && QS.has("framed");
const sb = IS_CONFIGURED && !DEMO && window.supabase?.createClient ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY) : null;
const NZ_TZ = "Pacific/Auckland";
const HANDOVER_MS = 24 * 3600e3;
const POLL_MS = 30e3;
// The client's pipeline, in order (client_leads.client_stage, sql/113).
const STAGES = [
  { k: "new", label: "New", hint: "Not called yet", cls: "gold" },
  { k: "no_answer", label: "Didn't answer", hint: "Rang, no answer", cls: "amber" },
  // Tried 3 times with no answer (24 Nov 2026): parked here, out of Call now.
  { k: "nurture", label: "Nurture", hint: "Tried 3 times - parked for later", cls: "grey" },
  // "Follow up" (Rocky, 9 Dec 2026: "Change the name of call scheduled to follow up then they select and date and
  // time and they get a text message at this date and time reminding them to follow up with that person"):
  // portal_tick texts every login with a mobile at that time (sql/113 step 5). The key stays call_scheduled.
  { k: "call_scheduled", label: "Follow up", hint: "We text you when it's time", cls: "blue", when: "When do you want to follow up?", whenNeeded: true },
  { k: "site_visit", label: "Site visit booked", hint: "Going out to see the job", cls: "green", when: "When is the visit?", whenNeeded: true, job: true },
  { k: "quote_to_send", label: "Quote to send", hint: "Seen the job, quote to do", cls: "purple" },
  { k: "quote_sent", label: "Quote sent", hint: "Waiting to hear back", cls: "purple", amount: "How much was the quote?" },
  { k: "won", label: "Job won", hint: "They said yes!", cls: "won", amount: "What's the job worth?" },
  { k: "lost", label: "Job lost", hint: "They didn't go ahead", cls: "grey", reasons: ["Went with someone else", "Price too high", "Changed their mind", "Stopped replying", "Other"] },
  { k: "not_qualified", label: "Not qualified", hint: "Not a job for you", cls: "grey", reasons: ["Too small", "Out of our area", "Not our kind of work", "Just looking", "Wrong number", "Other"] },
];
const STAGE = Object.fromEntries(STAGES.map(s => [s.k, s]));
// Nurture still exists (3 tries, no answer) but clients don't see it in their app
// (Max, 2 Dec 2026): it's left off the Pipeline and the stage picker.
const SHOWN_STAGES = STAGES.filter(s => s.k !== "nurture");
const CLOSED = new Set(["won", "lost", "not_qualified"]);
const EARLY = new Set(["new", "no_answer", "call_scheduled"]);
// How far a lead got, for the "from this month's leads" funnel.
const FUNNEL_RANK = { new: 0, no_answer: 0, call_scheduled: 1, site_visit: 2, quote_to_send: 2, quote_sent: 3, won: 4 };
const CALL_LABELS = { no_answer: "No answer", call_back: "Call back booked", site_visit: "Site visit booked", booked: "Booked in", consult_call: "Consultation call booked",
  not_interested: "Not interested", disqualified: "Not a fit", wrong_number: "Wrong number", qualified: "Interested", unreachable: "Couldn't reach them" };

const S = {
  me: null, client: null, leads: [], reports: null, tab: "leads", view: "call", q: "", period: "month",
  preview: null, openId: null, sheet: null, askFor: null, dialledAt: 0, known: null, loaded: false,
  saving: false, pick: null, more: false, plOpen: new Set(), drafts: {}, swReg: null, installEvt: null, alerts: "unknown",
};

/* ───────── little helpers ───────── */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "them";
const telHref = (p) => "tel:" + String(p || "").replace(/[^0-9+]/g, "");
const t = (iso) => iso ? new Date(iso).getTime() : 0;
const money = (n) => n == null || n === "" || isNaN(n) ? "-" : "$" + Number(n).toLocaleString("en-NZ", { maximumFractionDigits: Number(n) < 100 ? 2 : 0 });
const num = (n) => n == null || isNaN(n) ? "-" : Number(n).toLocaleString("en-NZ");
function ago(iso){
  const m = Math.max(0, Math.round((Date.now() - t(iso)) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hr${h === 1 ? "" : "s"} ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}
const when = (iso) => iso ? new Date(iso).toLocaleString("en-NZ", { timeZone: NZ_TZ, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "";
const clock = (iso) => iso ? new Date(iso).toLocaleTimeString("en-NZ", { timeZone: NZ_TZ, hour: "numeric", minute: "2-digit" }) : "";
const day = (iso) => iso ? new Date(iso).toLocaleDateString("en-NZ", { timeZone: NZ_TZ, day: "numeric", month: "long", year: "numeric" }) : "";
const nzDay = (d = new Date()) => new Date(d).toLocaleDateString("en-CA", { timeZone: NZ_TZ });
function whenWords(iso){
  if (!iso) return "";
  const d = nzDay(iso), today = nzDay(), tomorrow = nzDay(Date.now() + 86400e3);
  return d === today ? `today ${clock(iso)}` : d === tomorrow ? `tomorrow ${clock(iso)}` : when(iso);
}
function hoursLeft(ms){
  const h = Math.max(0, ms / 3600e3);
  return h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${Math.floor(h)} hr${Math.floor(h) === 1 ? "" : "s"}`;
}
const isPhone = () => matchMedia("(pointer: coarse)").matches || /iPhone|iPad|Android/i.test(navigator.userAgent);
const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installed = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const readOnly = () => S.me?.viewer === "team";
function toast(msg){
  const el = $("#pp-toast");
  el.textContent = msg; el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, 3600);
}
// The sales demo keeps nothing on the device (a real login on the same phone is untouched).
const demoStore = new Map();
const store = {
  get(k){ if (DEMO) return demoStore.get(k) ?? null; try { return localStorage.getItem(k); } catch(e){ return null; } },
  set(k, v){ if (DEMO) return void demoStore.set(k, v); try { localStorage.setItem(k, v); } catch(e){} },
};
function localInput(iso){
  const d = new Date(iso), pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ───────── what they put on the form ───────── */
// "when_are_you_hoping_to_complete_the_project" -> "When are you hoping to complete the project?"
function prettyQ(q){
  let s = String(q || "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return "";
  s = s.charAt(0).toUpperCase() + s.slice(1);
  if (!/[?:.]$/.test(s) && /^(what|when|how|where|are|do|does|is|which|who|why|would|can|have|will)\b/i.test(s)) s += "?";
  return s;
}
function prettyA(a){
  let s = Array.isArray(a) ? a.join(", ") : String(a ?? "");
  s = s.replace(/_/g, " ").replace(/\s+/g, " ").trim();
  if (/^asap$/i.test(s)) return "ASAP";
  return s && s === s.toLowerCase() ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}
const answers = (l) => (Array.isArray(l.answers) ? l.answers : [])
  .map(x => ({ q: prettyQ(x.q ?? x.question ?? x.label), a: prettyA(x.a ?? x.answer ?? x.value) }))
  .filter(x => x.q && x.a);
// A question's short label for the lead cards: "What are you looking to invest?" -> "Budget".
function shortQ(q){
  const s = q.replace(/[?:.]$/, "");
  if (/budget|invest|spend|price/i.test(s)) return "Budget";
  if (/when|timeframe|time frame|start|complete|how soon|timing/i.test(s)) return "When";
  if (/size|how big|m2|m²|square|metre|meter|length/i.test(s)) return "Size";
  if (/suburb|where|area|location|address|region/i.test(s)) return "Where";
  if (/own|homeowner/i.test(s)) return "Owns it";
  if (/what.*(need|done|after|looking|job|project|renovat|service|work)|describe|type of|which service/i.test(s)) return "Job";
  const words = s.replace(/^(what|which|how|do|are|is|would) (is |are |you |your )*/i, "").split(" ");
  return words.slice(0, 3).join(" ").replace(/^./, c => c.toUpperCase());
}

// How good a lead looks, from what they told us and how fresh it is. Plain
// reasons go with it so the client can see why one's at the top.
function rate(l){
  let score = 0;
  const why = [], warn = [];
  const age = Date.now() - t(l.at);
  if (age < 3600e3){ score += 3; why.push("Just came in"); }
  else if (age < 24 * 3600e3) score += 2;
  else if (age < 72 * 3600e3) score += 1;
  const qa = answers(l);
  const find = (re) => qa.find(x => re.test(x.q));
  const timing = find(/when|time ?frame|timing|start|complete|how soon|hoping/i);
  if (timing){
    const a = timing.a.toLowerCase();
    if (/asap|a\.s\.a\.p|immediate|urgent|right away|straight away|now|this week|next week|within (a|1|one|2|two) (week|month)|0.?1 month|1 month|less than|under (a|1|one) month|next month|soon/.test(a)){ score += 3; why.push("Wants it done soon"); }
    else if (/1.?3 month|2.?3 month|1.?2 month|few weeks|couple of months|within 3/.test(a)){ score += 2; why.push("Within a few months"); }
    else if (/3.?6|6.?12|6\+|6 months|over 6|later|next year|not sure|unsure|just (looking|browsing|researching)|no rush|planning/.test(a)){ score -= 1; warn.push("Not in a hurry"); }
  }
  const budget = find(/budget|invest|spend|price range|how much/i);
  if (budget){
    const nums = (budget.a.toLowerCase().match(/\d[\d,.]*\s*k?/g) || []).map(s => { const k = /k/.test(s); const v = parseFloat(s.replace(/[^\d.]/g, "")); return k ? v * 1000 : v; }).filter(v => !isNaN(v));
    const top = nums.length ? Math.max(...nums) : null;
    if (top != null){
      if (top >= 20000){ score += 3; why.push(`Budget ${budget.a}`); }
      else if (top >= 10000){ score += 2; why.push(`Budget ${budget.a}`); }
      else if (top >= 3000){ score += 1; why.push(`Budget ${budget.a}`); }
      else if (top > 0 && top < 1500){ score -= 1; warn.push(`Small budget (${budget.a})`); }
    } else if (!/not sure|unsure|don.?t know/i.test(budget.a)){ score += 1; why.push(`Budget: ${budget.a}`); }
  }
  const own = find(/own|homeowner|owner/i);
  if (own){
    if (/^y|yes|own/i.test(own.a)){ score += 1; why.push("Owns the property"); }
    else if (/^n|no|rent|tenant/i.test(own.a)){ score -= 2; warn.push("Doesn't own the property"); }
  }
  if (find(/size|how big|m2|m²|square|metre|meter|length|area of/i)){ score += 1; why.push("Gave the size"); }
  if (qa.length >= 3){ score += 1; if (why.length < 3) why.push("Filled in the whole form"); }
  if (l.address || l.city) score += 1;
  if (!l.phone){ score -= 5; warn.push("No phone number"); }
  // Google Ads leads always come through as Hot (Rocky, 6 Dec 2026).
  if (l.google) why.unshift("Google Ads lead");
  const tier = l.google || score >= 7 ? "hot" : score >= 4 ? "warm" : "cool";
  return { score, tier, label: { hot: "Hot", warm: "Warm", cool: "Cool" }[tier], why, warn };
}

/* ───────── where each lead is ───────── */
const stageOf = (l) => STAGE[l.stage] ? l.stage : "new";
// Still the client's to call? (Our team takes over early-stage leads it's
// rung or been handed; anything booked is the client's whatever happened.)
const withUs = (l) => l.ours && EARLY.has(stageOf(l));
// Moved on in their own GoHighLevel (status in_ghl): not one to ring from here.
const inGhl = (l) => l.status === "in_ghl";
const handoverAt = (l) => l.client_calls && !l.ours && stageOf(l) === "new" && !l.dialled_at ? t(l.assigned_at || l.at) + HANDOVER_MS : null;
const tries = (l) => (l.log || []).filter(x => x.by === "you" && x.outcome === "no_answer").length;
// Didn't answer sequence (sql/113): call 1 no answer -> back in Call now the
// next day; call 2 -> "did they get back to you?" the day after and one last
// try a week after call 2; call 3 -> the same question, then Mr Priceless.
const naCount = (l) => l.na_count ?? tries(l);
const callAgainDue = (l) => stageOf(l) === "no_answer" && !l.checkin && !inGhl(l) && l.call_due_at && t(l.call_due_at) <= Date.now();
const callAgainTag = (l) => callAgainDue(l) ? (naCount(l) >= 2 ? "Last try - 3rd call" : "Call again - 2nd call") : "";
// The "did they get back to you?" box: after call 2, No just waits for the last try.
function askHtml(l, big){
  const first = firstName(l.name), final = l.checkin_final !== false;
  const line = final
    ? `Not yet? You can pass them to the Mr Priceless team.`
    : `Not yet? They'll come back for one last call${l.call_due_at ? ` on ${esc(dayWords(l.call_due_at))}` : " next week"}.`;
  return `<div class="pp-ask${big ? " big" : ""}">
      <b>Did ${esc(first)} get back to you?</b>
      <span>${big ? `You couldn't reach them${(l.last_na_at || l.first_na_at) ? ` on ${esc(when(l.last_na_at || l.first_na_at))}` : ""}. ` : ""}${line}</span>
      <div><button type="button" class="pp-btn pp-btn-dark" ${big ? `data-act="ask-yes"` : `data-ask-yes="${esc(l.id)}"`}>${big ? "Yes - tell us what happened" : "Yes - update it"}</button><button type="button" class="pp-btn pp-btn-light" data-ask-no="${esc(l.id)}">${final ? "No - pass to Mr Priceless" : "No - try again next week"}</button></div>
    </div>`;
}
const dayWords = (iso) => new Date(iso).toLocaleDateString("en-NZ", { weekday: "long", day: "numeric", month: "short" });
const nextAt = (l) => l.next_at || null;
function matchQ(l){
  const q = S.q.trim().toLowerCase();
  return !q || [l.name, l.phone, l.email, l.city, l.address, l.form, ...answers(l).map(x => x.a)].join(" ").toLowerCase().includes(q);
}
const byRank = (a, b) => rate(b).score - rate(a).score || t(b.at) - t(a.at);
// The Call now screen: who to ring, then who didn't answer (each with a live
// clock to when Mr Priceless steps in). Everything else lives in the Pipeline.
function callNow(){
  const L = S.leads.filter(matchQ), now = Date.now(), mine = (l) => !withUs(l);
  const st = (k) => L.filter(l => stageOf(l) === k);
  const due = st("call_scheduled").filter(l => mine(l) && nextAt(l) && t(nextAt(l)) <= now + 3600e3).sort((a, b) => t(nextAt(a)) - t(nextAt(b)));
  return [
    { k: "call", title: "Call now", sub: "Best ones at the top. Ring them fast - it wins more jobs.",
      list: [...st("new").filter(l => mine(l) && !l.checkin && !inGhl(l)).sort(byRank),
             ...L.filter(l => mine(l) && callAgainDue(l)).sort((a, b) => t(a.call_due_at) - t(b.call_due_at)), ...due] },
    { k: "noanswer", title: "Didn't answer", sub: "They'll move back up to Call now when it's time to try again.",
      // Every lead with the red "Did they get back to you?" question goes here too,
      // even one still at New (they tapped Call but never said what happened).
      list: L.filter(l => mine(l) && !inGhl(l) && ((stageOf(l) === "no_answer" && !callAgainDue(l)) || l.checkin)).sort((a, b) => (b.checkin ? 1 : 0) - (a.checkin ? 1 : 0) || (timerFor(a)?.until ?? Infinity) - (timerFor(b)?.until ?? Infinity)) },
  ];
}
const callCount = () => callNow().reduce((n, x) => n + x.list.length, 0);
// When does a lead go to Mr Priceless (or get the 24-hour check-in)?
function timerFor(l){
  if (!l.client_calls || withUs(l) || inGhl(l)) return null;
  // No "Goes to Mr Priceless" clocks (24 Nov 2026, Rocky): a lead in their list stays theirs.
  if (l.checkin) return null;
  if (stageOf(l) === "no_answer" && l.call_due_at){
    const due = t(l.call_due_at), last = naCount(l) >= 2;
    return due > Date.now() ? { until: due, label: last ? "Last try in" : "Call again in", done: "Time to call again" } : null;
  }

  return null;
}
function timerHtml(l, big){
  const x = timerFor(l);
  if (!x) return "";
  return `<span class="pp-timer${big ? " big" : ""}" data-until="${x.until}" data-label="${esc(x.label)}" data-done="${esc(x.done)}">${esc(timerText(x.until, x.label, x.done))}</span>`;
}
function timerText(until, label, done){
  const ms = until - Date.now();
  if (ms <= 0) return done;
  const h = Math.floor(ms / 3600e3), m = Math.floor(ms % 3600e3 / 60000), sec = Math.floor(ms % 60000 / 1000);
  if (h >= 48) return `${label} ${Math.floor(h / 24)}d ${h % 24}h`;
  return `${label} ${h}h ${String(m).padStart(2, "0")}m ${String(sec).padStart(2, "0")}s`;
}
// Every second: move the clocks on without redrawing the page.
function tickTimers(){
  $$(".pp-timer").forEach(el => {
    const until = Number(el.dataset.until), left = until - Date.now();
    el.textContent = timerText(until, el.dataset.label, el.dataset.done);
    el.classList.toggle("soon", left < 4 * 3600e3);
    el.classList.toggle("over", left <= 0);
  });
}

/* ───────── data ───────── */
async function rpc(fn, args){
  if (!sb) return demoRpc(fn, args);
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw error;
  return data;
}
const clientArg = () => ({ p_client: S.preview || null });

async function loadAll(first){
  const me = await rpc("portal_me", clientArg());
  S.me = me; S.client = me.client;
  if (me.viewer === "team" && !S.preview) S.preview = me.client.id;
  const [leads, reports] = await Promise.all([rpc("portal_leads", { ...clientArg(), p_days: 400 }), rpc("portal_reports", clientArg()).catch(e => { console.warn(e); return { reports: [], lifetime: {} }; })]);
  noticeNew(leads || [], first);
  S.leads = leads || []; S.reports = reports || { reports: [], lifetime: {} };
  S.loaded = true;
  render();
}
async function refreshLeads(){
  if (!S.loaded || document.hidden) return;
  try {
    const leads = await rpc("portal_leads", { ...clientArg(), p_days: 400 });
    // Nothing new: leave the page alone (a redraw mid-tap would swallow the tap).
    if (JSON.stringify(leads || []) === JSON.stringify(S.leads)) return;
    noticeNew(leads || [], false);
    S.leads = leads || [];
    if (!(S.openId && document.activeElement?.closest?.("#pp-sheet"))) render();
  } catch(e){ console.warn(e); }
}

// A new lead while the portal's open: a chime and a flashing tab. (Phone
// alerts come from the server, even when the app is closed.)
function noticeNew(leads, first){
  const ids = new Set(leads.map(l => l.id));
  if (first || !S.known){ S.known = ids; return; }
  const fresh = leads.filter(l => !S.known.has(l.id) && Date.now() - t(l.at) < 6 * 3600e3);
  S.known = ids;
  if (!fresh.length || readOnly()) return;
  chime();
  flashTitle(`New lead: ${fresh[0].name || "someone"}`);
}
function chime(){
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [880, 1320].forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f; o.connect(g); g.connect(ctx.destination);
      const at = ctx.currentTime + i * 0.18;
      g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.25, at + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.35);
      o.start(at); o.stop(at + 0.4);
    });
  } catch(e){}
}
let titleTimer = null;
function flashTitle(msg){
  const base = "Mr Priceless - My Leads";
  clearInterval(titleTimer);
  let on = false;
  titleTimer = setInterval(() => { document.title = (on = !on) ? msg : base; }, 1000);
  const stop = () => { if (!document.hidden){ clearInterval(titleTimer); document.title = base; } };
  setTimeout(stop, 3000);
  document.addEventListener("visibilitychange", stop, { once: true });
}

/* ───────── render ───────── */
function render(){
  if (!S.client) return;
  $("#pp-biz").textContent = S.client.name;
  const n = S.leads.filter(l => l.checkin || (stageOf(l) === "new" && !withUs(l) && !inGhl(l))).length;
  const c = $("#pp-count"); c.hidden = !n; c.textContent = n;
  $$("#pp-tabs [data-tab]").forEach(x => x.classList.toggle("active", x.dataset.tab === S.tab));
  $$("[data-pane]").forEach(p => { p.hidden = p.dataset.pane !== S.tab; });
  $(".pp-main")?.classList.toggle("wide", S.tab === "leads" && S.view === "board");
  renderPreview();
  if (S.tab === "leads") renderLeads();
  if (S.tab === "reports") renderReports();
  if (S.tab === "account") renderAccount();
  if (S.sheet) renderSheet();
}

// The team sees any client's portal read-only; a client with more than one
// business can switch between them.
function renderPreview(){
  const el = $("#pp-preview"), list = S.me.clients || [];
  if (!readOnly() && list.length < 2){ el.hidden = true; return; }
  el.hidden = false;
  el.classList.toggle("team", readOnly());
  const pick = `<select id="pp-preview-client" aria-label="Business">${list.map(c => `<option value="${esc(c.id)}"${c.id === S.client.id ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</select>`;
  el.innerHTML = readOnly() ? `<b>Team preview</b><span>This is what the client sees. Anything you change here is saved for real and shows to them as Mr Priceless.</span>${pick}` : `<span>Business</span>${pick}`;
}

function stageChip(l){
  const s = STAGE[stageOf(l)], na = nextAt(l);
  let text = stageOf(l) === "nurture" ? STAGE.no_answer.label : s.label; // clients never see "Nurture"
  if (stageOf(l) === "call_scheduled" && na) text = `Follow up ${whenWords(na)}`;
  else if (stageOf(l) === "site_visit" && na) text = `Visit ${whenWords(na)}`;
  else if (stageOf(l) === "quote_sent" && l.quote_amount) text = `Quote sent · ${money(l.quote_amount)}`;
  else if (stageOf(l) === "won" && l.job_value) text = `Won · ${money(l.job_value)}`;
  else if (stageOf(l) === "no_answer" && tries(l) > 1) text = `Didn't answer · ${tries(l)} tries`;
  return `<span class="pp-st pp-st-${s.cls}">${esc(text)}</span>`;
}
function leadCardHtml(l, section){
  const r = rate(l), qa = answers(l), st = stageOf(l), early = EARLY.has(st);
  const where = l.city || l.address || "";
  const quick = section === "visited" ? ["quote_to_send", "Quote to send →"] : section === "quote" ? ["quote_sent", "Quote sent →"] : section === "chase" ? ["won", "Won it →"] : null;
  return `<li class="pp-lead${l.checkin ? " checkin" : ""}${CLOSED.has(st) ? " done" : ""}${!l.seen_at && st === "new" ? " unseen" : ""}">
    ${l.checkin ? askHtml(l, false) : ""}
    <div class="pp-lead-row">
      <button type="button" class="pp-lead-main" data-open="${esc(l.id)}">
        <span class="pp-lead-top">
          ${early && !withUs(l) ? `<span class="pp-tier pp-${r.tier}">${r.label}</span>` : ""}
          <b class="pp-lead-name">${esc(l.name || "No name")}</b>
          <span class="pp-lead-when">${esc(ago(l.at))}</span>
        </span>
        ${callAgainTag(l) ? `<span class="pp-again">${esc(callAgainTag(l))}</span>` : ""}
        <span class="pp-lead-sub">${esc([l.form, where].filter(Boolean).join(" · "))}</span>
        ${qa.length ? `<span class="pp-card-qa">${qa.slice(0, 4).map(x => `<span${x.a.length > 26 ? ` class="wide"` : ""}><i>${esc(shortQ(x.q))}</i><b>${esc(x.a)}</b></span>`).join("")}</span>` : `<span class="pp-noqa">No form answers came through</span>`}
        <span class="pp-lead-tags">${section === "pipeline" || !early ? stageChip(l) : st !== "new" ? stageChip(l) : ""}
          ${withUs(l) ? `<span class="pp-ours">Mr Priceless is calling them</span>` : ""}
          ${timerHtml(l)}
        </span>
      </button>
      ${l.phone ? `<a class="pp-call-round" href="${esc(telHref(l.phone))}" data-dial="${esc(l.id)}" aria-label="Call ${esc(l.name || "them")}">☎</a>` : ""}
    </div>
    ${quick ? `<button type="button" class="pp-quick" data-quick="${quick[0]}" data-id="${esc(l.id)}">${esc(quick[1])}</button>` : ""}
  </li>`;
}

function inPeriod(iso){
  const ms = t(iso), now = new Date();
  if (S.period === "all") return true;
  if (S.period === "90") return Date.now() - ms < 90 * 86400e3;
  const nz = nzDay(ms).slice(0, 7), thisM = nzDay(now).slice(0, 7);
  if (S.period === "month") return nz === thisM;
  const d = new Date(now.toLocaleString("en-US", { timeZone: NZ_TZ })); d.setDate(1); d.setMonth(d.getMonth() - 1);
  return nz === `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function reachedRank(l){
  let r = FUNNEL_RANK[stageOf(l)] ?? -1;
  for (const n of l.notes || []){ if (n.stage && FUNNEL_RANK[n.stage] != null) r = Math.max(r, FUNNEL_RANK[n.stage]); if (n.from && FUNNEL_RANK[n.from] != null) r = Math.max(r, FUNNEL_RANK[n.from]); }
  return r;
}
function summaryHtml(){
  const L = S.leads.filter(l => inPeriod(l.at));
  const spoke = L.filter(l => reachedRank(l) >= 1).length, visits = L.filter(l => reachedRank(l) >= 2).length;
  const quotes = L.filter(l => reachedRank(l) >= 3), won = L.filter(l => stageOf(l) === "won");
  const qv = quotes.reduce((s, l) => s + (Number(l.quote_amount) || 0), 0), wv = won.reduce((s, l) => s + (Number(l.job_value) || 0), 0);
  // How fast they ring new leads: their first tap of Call (or first call saved).
  const speeds = L.filter(l => l.client_calls).map(l => {
    const first = [l.dialled_at, ...(l.log || []).filter(x => x.by === "you").map(x => x.at)].filter(Boolean).map(t).sort((a, b) => a - b)[0];
    return first ? first - t(l.at) : null;
  }).filter(x => x != null && x >= 0).sort((a, b) => a - b);
  const med = speeds.length ? speeds[Math.floor(speeds.length / 2)] : null;
  const speedTxt = med == null ? "-" : med < 3600e3 ? `${Math.max(1, Math.round(med / 60000))} min` : `${Math.round(med / 3600e3)} hrs`;
  const periods = [["month", "This month"], ["last", "Last month"], ["90", "Last 90 days"], ["all", "All time"]];
  return `<section class="pp-sum">
    <div class="pp-sum-head"><h2>How your leads are going</h2>
      <select id="pp-period" aria-label="Period">${periods.map(([k, l]) => `<option value="${k}"${S.period === k ? " selected" : ""}>${l}</option>`).join("")}</select></div>
    <div class="pp-funnel">
      <div><b>${L.length}</b><span>Leads</span></div>
      <div><b>${spoke}</b><span>Spoke to</span></div>
      <div><b>${visits}</b><span>Site visits</span></div>
      <div><b>${quotes.length}</b><span>Quotes${qv ? ` · ${money(qv)}` : ""}</span></div>
      <div class="won"><b>${won.length}</b><span>Won${wv ? ` · ${money(wv)}` : ""}</span></div>
    </div>
    ${S.client.client_calls && speeds.length ? `<p class="pp-speed${med != null && med <= 15 * 60e3 ? " good" : ""}">You usually ring new leads within <b>${esc(speedTxt)}</b>${med != null && med <= 5 * 60e3 ? " - brilliant." : med != null && med <= 3600e3 ? ". Under 5 minutes wins the most jobs." : ". The sooner the better - under 5 minutes wins the most jobs."}</p>` : ""}
  </section>`;
}

// How it works, in three steps. Shown until they tap Got it.
function welcomeHtml(){
  // (The demo page beside the phone already explains it.)
  if (readOnly() || FRAMED || store.get("mpp_welcome") === "1") return "";
  const mine = S.client.client_calls;
  return `<div class="pp-welcome">
    <b>How it works</b>
    <ol>${mine ? `<li><i>1</i><span>A new lead comes in - your phone buzzes</span></li>
      <li><i>2</i><span>Tap the green phone to call them</span></li>
      <li><i>3</i><span>Tap what happened - that's it</span></li>`
      : `<li><i>1</i><span>Our team calls your new leads and books them in</span></li>
      <li><i>2</i><span>Open a lead to see what they told us</span></li>
      <li><i>3</i><span>Tap what happened next - quote sent, job won</span></li>`}</ol>
    <button type="button" class="pp-btn pp-btn-gold" data-act="welcome-ok">Got it</button>
  </div>`;
}
// Phone alerts are paused (Rocky, 18 Nov 2026: the texts are doing the job), so
// nobody is asked to set them up. Flip to false to bring them back.
const ALERTS_PAUSED = true;
function alertsBannerHtml(){
  if (ALERTS_PAUSED || readOnly() || S.alerts === "on" || S.alerts === "unsupported" || store.get("mpp_alerts_later") === nzDay()) return "";
  return `<div class="pp-alertbar">
    <span>🔔</span><div><b>Get new leads on your phone</b><small>A notification the second one comes in, even when this app is closed.</small></div>
    <button type="button" class="pp-btn pp-btn-gold" data-act="alerts-setup">Set it up</button>
    <button type="button" class="pp-x" data-act="alerts-later" aria-label="Not now">×</button>
  </div>`;
}

// "Add to home screen" - a big bar at the top on a phone until it's on their
// home screen (or they tap × for today). Android with Chrome's install prompt:
// one tap. iPhone / everything else: a sheet with the steps.
function installBannerHtml(){
  if (DEMO) return demoBarHtml();
  if (readOnly() || installed() || store.get("mpp_installed") || !isPhone() || store.get("mpp_install_later") === nzDay()) return "";
  return `<div class="pp-installbar">
    <span class="pp-installbar-icon">📲</span>
    <div><b>Put My Leads on your home screen</b><small>Opens like a normal app, in one tap.</small></div>
    <button type="button" class="pp-btn pp-btn-gold pp-btn-big" data-act="install-start"${S.installWait && !S.installEvt ? " disabled" : ""}>${S.installEvt && S.installWait ? "Tap to install now" : S.installWait ? "Getting it ready…" : "Add to home screen"}</button>
    <button type="button" class="pp-x" data-act="install-later" aria-label="Not now">×</button>
  </div>`;
}
function renderInstallSheet(){
  const ios = isIOS(), android = /Android/i.test(navigator.userAgent);
  const notSafari = ios && /CriOS|FxiOS|EdgiOS/i.test(navigator.userAgent);
  const steps = ios ? `<ol class="pp-install">
      ${notSafari ? `<li><b>Open this page in Safari</b><span>Copy the address at the top and paste it into Safari - adding to the home screen works best from there.</span></li>` : ""}
      <li><b>Tap the Share button</b><span>Newer iPhones: tap the three dots (•••) at the bottom right, then Share. Older iPhones: the square with an arrow pointing up, in the middle of the bottom bar (top right on an iPad).</span></li>
      <li><b>Tap "Add to Home Screen"</b><span>Scroll down the list (or tap More / View More) if you can't see it. Then tap Add.</span></li>
      <li><b>Open "My Leads" from your home screen</b><span>It's the Mr Priceless icon. You'll stay signed in.</span></li>
    </ol>`
    : `<ol class="pp-install">
      <li><b>Tap the three dots</b><span>Top right of Chrome.</span></li>
      <li><b>Tap "Add to Home screen" or "Install app"</b><span>Then tap Install (or Add).</span></li>
      <li><b>Open "My Leads" from your home screen</b><span>It's the Mr Priceless icon. You'll stay signed in.</span></li>
    </ol>${android ? "" : `<p class="pp-muted pp-small">Not in Chrome? Open this page in Chrome first.</p>`}`;
  $("#pp-sheet").innerHTML = `
    <div class="pp-sheet-head"><button type="button" class="pp-back" data-act="close">‹ Back</button></div>
    <h2 class="pp-sheet-name">Add My Leads to your home screen</h2>
    <p class="pp-sheet-sub">A one-off. After this it opens like any other app on your phone.</p>
    <section class="pp-block">${steps}</section>`;
}

function renderLeads(){
  const el = $("#pp-leads");
  if (S.view !== "board") S.view = "call";
  const secs = callNow(), n = secs[0].list.length, na = secs[1].list.length;
  const views = [["call", "Call now", n + na], ["board", "Pipeline", null]];
  let body;
  if (S.view === "board") body = boardHtml();
  else {
    body = secs.map(x => `<section class="pp-sec pp-sec-${x.k}">
        <h3>${esc(x.title)} <b>${x.list.length}</b></h3>${x.sub ? `<p>${esc(x.sub)}</p>` : ""}
        ${x.list.length ? `<ul class="pp-list">${x.list.map(l => leadCardHtml(l, x.k)).join("")}</ul>`
          : `<div class="pp-empty">${x.k === "call" ? (S.leads.length ? "Nobody to call right now. New leads show up here the moment they come in." : "No leads yet. They'll show up here the moment they come in.") : "Nobody waiting on a call back."}</div>`}
      </section>`).join("") + summaryHtml();
  }
  const checkins = S.leads.filter(l => l.checkin).length;
  el.innerHTML = `
    ${installBannerHtml()}
    ${welcomeHtml()}
    ${alertsBannerHtml()}
    <div class="pp-hero"><div>
      <h1>${S.view === "board" ? "Your pipeline" : checkins ? `${checkins} lead${checkins === 1 ? "" : "s"} need${checkins === 1 ? "s" : ""} an answer` : n ? `${n} lead${n === 1 ? "" : "s"} to call` : "Your leads"}</h1>
      <p>${S.view === "board" ? "Every lead, from new to job won. Tap one to update it." : S.client.client_calls ? "Tap the green phone to call. Then tap what happened." : "Our team calls your new leads and books them in. Follow them in Pipeline."}</p>
    </div></div>
    <nav class="pp-pipe pp-views" aria-label="Leads">${views.map(([k, label, c]) => `<button type="button" data-view="${k}" class="${S.view === k ? "active" : ""}"><span>${esc(label)}</span>${c ? `<b>${c}</b>` : ""}</button>`).join("")}</nav>
    ${S.leads.length > 8 || S.q ? `<input type="search" id="pp-search" placeholder="Find a lead by name, phone or suburb" value="${esc(S.q)}" aria-label="Search leads">` : ""}
    ${body}`;
}

/* ───────── the board: drag leads between stages ───────── */
// Won / lost / not qualified only show the last 60 days, so the board stays short.
const BOARD_CLOSED_MS = 60 * 86400e3;
// Dropping on these asks a quick question first (time, amount or reason);
// the rest move straight away.
const ASK_ON_DROP = new Set(["call_scheduled", "site_visit", "quote_sent", "won", "lost", "not_qualified"]);
const narrow = () => matchMedia("(max-width: 760px)").matches;
function boardHtml(){
  const L = S.leads.filter(matchQ);
  if (narrow()){
    const secs = SHOWN_STAGES.map(s => {
      let list = L.filter(l => stageOf(l) === s.k);
      if (CLOSED.has(s.k)) list = list.filter(l => Date.now() - t(l.stage_at || l.at) < BOARD_CLOSED_MS);
      list.sort(EARLY.has(s.k) ? byRank : s.k === "call_scheduled" || s.k === "site_visit" ? (a, b) => t(nextAt(a)) - t(nextAt(b)) : (a, b) => t(b.stage_at || b.at) - t(a.stage_at || a.at));
      return { s, list };
    });
    if (!secs.some(x => x.list.length)) return `<div class="pp-empty">${S.q ? "No leads match that." : "No leads yet. They'll show up here the moment they come in."}</div>`;
    // Every stage folded to one line (name, count, $ for quotes / won); tap to
    // open it. What's open stays open when the list refreshes (S.plOpen).
    return `<p class="pp-board-tip">Tap a stage to see its leads.</p>` + secs.map(({ s, list }) => {
      const total = s.k === "quote_sent" ? list.reduce((n, l) => n + (Number(l.quote_amount) || 0), 0) : s.k === "won" ? list.reduce((n, l) => n + (Number(l.job_value) || 0), 0) : 0;
      const open = list.length && (S.plOpen.has(s.k) || (S.q && list.length));
      return `<details class="pp-plist pp-col-${s.cls}${list.length ? "" : " empty"}" data-plist="${s.k}"${open ? " open" : ""}>
        <summary><b>${esc(s.label)}</b>${total ? `<em>${esc(money(total))}</em>` : ""}<span>${list.length}</span></summary>
        ${list.length ? `<ul class="pp-prows">${list.map(plRowHtml).join("")}</ul>${CLOSED.has(s.k) ? `<p class="pp-col-note">Last 60 days</p>` : ""}` : ""}
      </details>`;
    }).join("");
  }
  const cols = SHOWN_STAGES.map(s => {
    let list = L.filter(l => stageOf(l) === s.k);
    if (CLOSED.has(s.k)) list = list.filter(l => Date.now() - t(l.stage_at || l.at) < BOARD_CLOSED_MS);
    list.sort(EARLY.has(s.k) ? byRank : s.k === "call_scheduled" || s.k === "site_visit" ? (a, b) => t(nextAt(a)) - t(nextAt(b)) : (a, b) => t(b.stage_at || b.at) - t(a.stage_at || a.at));
    const total = s.k === "quote_sent" ? list.reduce((n, l) => n + (Number(l.quote_amount) || 0), 0) : s.k === "won" ? list.reduce((n, l) => n + (Number(l.job_value) || 0), 0) : 0;
    return `<section class="pp-col pp-col-${s.cls}" data-col="${s.k}">
      <header><b>${esc(s.label)}</b><span>${list.length}${total ? ` · ${money(total)}` : ""}</span></header>
      <ul>${list.map(boardCardHtml).join("")}</ul>
      ${list.length ? "" : `<p class="pp-col-empty">Drag a lead here</p>`}
      ${CLOSED.has(s.k) ? `<p class="pp-col-note">Last 60 days</p>` : ""}
    </section>`;
  }).join("");
  return `<p class="pp-board-tip">${isPhone() ? "Press and hold a lead, then drag it to another stage. Tap to open it." : "Drag a lead to another stage. Click to open it."}</p>
    <div class="pp-board" id="pp-board">${cols}</div>`;
}
// One short line per lead in the phone Pipeline: name, the one detail that
// matters for its stage, and a call button. Tap it to open the lead.
function plRowHtml(l){
  const st = stageOf(l), na = nextAt(l);
  const extra = l.checkin ? "Did they get back to you?" : callAgainTag(l) ? callAgainTag(l)
    : (st === "call_scheduled" || st === "site_visit") && na ? whenWords(na)
    : st === "quote_sent" && l.quote_amount ? `Quote ${money(l.quote_amount)}` : st === "won" && l.job_value ? money(l.job_value)
    : st === "no_answer" && tries(l) ? `${tries(l)} ${tries(l) === 1 ? "try" : "tries"} · ${ago(l.at)}` : CLOSED.has(st) && l.lost_reason ? l.lost_reason : ago(l.at);
  return `<li class="pp-prow${l.checkin ? " checkin" : ""}">
    <button type="button" class="pp-prow-main" data-open="${esc(l.id)}">
      <b>${esc(l.name || "No name")}</b>
      <small>${esc(extra)}${withUs(l) ? ` · <i>Mr Priceless calling</i>` : ""}</small>
    </button>
    ${l.phone ? `<a class="pp-prow-call" href="${esc(telHref(l.phone))}" data-dial="${esc(l.id)}" aria-label="Call ${esc(l.name || "them")}">☎</a>` : ""}
  </li>`;
}
function boardCardHtml(l){
  const r = rate(l), st = stageOf(l), qa = answers(l).slice(0, 2), na = nextAt(l);
  const extra = (st === "call_scheduled" || st === "site_visit") && na ? whenWords(na)
    : st === "quote_sent" && l.quote_amount ? money(l.quote_amount) : st === "won" && l.job_value ? money(l.job_value)
    : st === "no_answer" && tries(l) ? `${tries(l)} ${tries(l) === 1 ? "try" : "tries"}` : CLOSED.has(st) && l.lost_reason ? l.lost_reason : "";
  return `<li class="pp-bcard${l.checkin ? " checkin" : ""}" data-card="${esc(l.id)}">
    <div class="pp-bcard-top">${EARLY.has(st) && !withUs(l) ? `<span class="pp-tier pp-${r.tier}">${r.label}</span>` : ""}<b>${esc(l.name || "No name")}</b><small>${esc(ago(l.at))}</small></div>
    ${qa.length ? `<div class="pp-bcard-qa">${qa.map(x => `<span><i>${esc(shortQ(x.q))}</i> ${esc(x.a)}</span>`).join("")}</div>` : ""}
    <div class="pp-bcard-foot">
      ${l.checkin ? `<span class="pp-bflag">Did they get back to you?</span>` : withUs(l) ? `<span class="pp-bflag us">Mr Priceless calling</span>` : extra ? `<span class="pp-bextra">${esc(extra)}</span>` : "<span></span>"}
      ${l.phone ? `<a class="pp-bcall" href="${esc(telHref(l.phone))}" data-dial="${esc(l.id)}" aria-label="Call ${esc(l.name || "them")}">☎</a>` : ""}
    </div>
  </li>`;
}
async function moveLead(id, k){
  const l = S.leads.find(x => x.id === id);
  if (!l || stageOf(l) === k) return;
  // Stages that need a time, amount or reason: open the lead with that stage picked.
  if (ASK_ON_DROP.has(k)){ openLead(id, { pick: k }); return; }
  const note = await askNote(l, k);
  if (!note) return;
  const was = l.stage;
  l.stage = k; l.stage_at = new Date().toISOString();
  render();
  try {
    await rpc("portal_update_lead", { p_lead: id, p_stage: k, p_note: note, p_when: null, p_amount: null, p_reason: null });
    delete S.drafts[id];
    toast(`Moved ${firstName(l.name)} to ${STAGE[k].label}.`);
    await refreshAfterSave(); render();
  } catch(e){
    l.stage = was; render();
    toast("Couldn't move that - check your internet and try again.");
  }
}
// One drag for mouse and touch (pointer events). On touch it starts after a
// short press-and-hold, so a normal swipe still scrolls the page and board.
const DRAG = { el: null, id: null, ghost: null, x: 0, y: 0, sx: 0, sy: 0, dx: 0, dy: 0, timer: null, on: false, over: null, type: "", ended: 0, raf: 0 };
function dragReset(){
  clearTimeout(DRAG.timer); cancelAnimationFrame(DRAG.raf);
  if (DRAG.ghost) DRAG.ghost.parentNode?.removeChild(DRAG.ghost);
  DRAG.el?.classList.toggle("dragging", false);
  DRAG.el?.classList.toggle("pressing", false);
  $$(".pp-col.over").forEach(c => c.classList.toggle("over", false));
  document.body.classList.toggle("pp-dragging", false);
  Object.assign(DRAG, { el: null, id: null, ghost: null, timer: null, on: false, over: null });
}
function dragStart(){
  const r = DRAG.el.getBoundingClientRect();
  DRAG.on = true;
  DRAG.dx = DRAG.x - r.left; DRAG.dy = DRAG.y - r.top;
  const g = DRAG.el.cloneNode(true);
  g.classList.add("pp-ghost"); g.style.width = r.width + "px";
  document.body.appendChild(g);
  DRAG.ghost = g;
  DRAG.el.classList.toggle("pressing", false); DRAG.el.classList.add("dragging");
  document.body.classList.add("pp-dragging");
  if (DRAG.type === "touch") try { navigator.vibrate?.(15); } catch(e){}
  dragMove();
}
function dragMove(){
  if (!DRAG.on) return;
  DRAG.ghost.style.transform = `translate(${DRAG.x - DRAG.dx}px, ${DRAG.y - DRAG.dy}px) rotate(2deg)`;
  const col = document.elementFromPoint(DRAG.x, DRAG.y)?.closest?.(".pp-col") || null;
  if (col !== DRAG.over){ DRAG.over?.classList.toggle("over", false); col?.classList.add("over"); DRAG.over = col; }
  // Near an edge: scroll the board sideways (and the page up or down).
  cancelAnimationFrame(DRAG.raf);
  const board = $("#pp-board"), edge = 48;
  let sx = 0, sy = 0;
  if (board){ const b = board.getBoundingClientRect(); if (DRAG.x < b.left + edge) sx = -14; else if (DRAG.x > b.right - edge) sx = 14; }
  if (DRAG.y < 90) sy = -12; else if (DRAG.y > innerHeight - 90) sy = 12;
  if (sx || sy) DRAG.raf = requestAnimationFrame(() => { if (sx && board) board.scrollLeft += sx; if (sy) scrollBy(0, sy); dragMove(); });
}
function bindBoardDrag(){
  document.addEventListener("pointerdown", (e) => {
    const card = e.target.closest?.(".pp-bcard");
    if (!card || e.target.closest("a, button") || (e.pointerType === "mouse" && e.button !== 0)) return;
    dragReset();
    Object.assign(DRAG, { el: card, id: card.dataset.card, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, type: e.pointerType });
    if (e.pointerType !== "mouse"){
      card.classList.add("pressing");
      DRAG.timer = setTimeout(() => { if (DRAG.el === card) dragStart(); }, 320);
    }
  });
  document.addEventListener("pointermove", (e) => {
    if (!DRAG.el) return;
    DRAG.x = e.clientX; DRAG.y = e.clientY;
    const moved = Math.hypot(e.clientX - DRAG.sx, e.clientY - DRAG.sy);
    if (!DRAG.on){
      if (DRAG.type === "mouse"){ if (moved > 6) dragStart(); }
      else if (moved > 10) dragReset(); // moved before the hold: it's a scroll
      return;
    }
    e.preventDefault();
    dragMove();
  });
  // While dragging on a phone, stop the page from scrolling under the finger.
  document.addEventListener("touchmove", (e) => { if (DRAG.on) e.preventDefault(); }, { passive: false });
  document.addEventListener("contextmenu", (e) => { if (e.target.closest?.(".pp-bcard")) e.preventDefault(); });
  const end = (e) => {
    if (!DRAG.el) return;
    const wasOn = DRAG.on, id = DRAG.id, to = DRAG.over?.dataset.col;
    dragReset();
    if (wasOn){ DRAG.ended = Date.now(); if (e.type === "pointerup" && to) moveLead(id, to); }
  };
  document.addEventListener("pointerup", end);
  document.addEventListener("pointercancel", end);
}

/* ───────── one lead ───────── */
function openLead(id, opts = {}){
  const l = S.leads.find(x => x.id === id);
  if (!l) return;
  // The phone's back button closes the lead instead of leaving the portal.
  if (!S.sheet) try { history.pushState({ sheet: 1 }, ""); } catch(e){}
  S.openId = id; S.sheet = "lead"; S.pick = opts.pick || null; S.askFor = opts.ask ? id : null; S.more = false;
  $("#pp-sheet-wrap").hidden = false;
  document.body.classList.add("pp-locked");
  renderSheet();
  $("#pp-sheet").scrollTop = 0;
  if (opts.ask || opts.pick) setTimeout(() => $("#pp-move")?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
  if (!readOnly() && !l.seen_at){ l.seen_at = new Date().toISOString(); rpc("portal_log_call", { p_lead: id, p_outcome: "seen" }).catch(() => {}); }
}
function openSheet(kind){
  if (!S.sheet) try { history.pushState({ sheet: 1 }, ""); } catch(e){}
  S.sheet = kind; S.openId = null;
  $("#pp-sheet-wrap").hidden = false;
  document.body.classList.add("pp-locked");
  renderSheet();
  $("#pp-sheet").scrollTop = 0;
}
function closeSheet(){
  if (history.state?.sheet){ history.back(); return; }
  shutSheet();
}
function shutSheet(){
  S.openId = null; S.sheet = null; S.askFor = null; S.pick = null;
  $("#pp-sheet-wrap").hidden = true;
  document.body.classList.remove("pp-locked");
  render();
}
function renderSheet(){
  if (S.sheet === "alerts") return renderAlertsSheet();
  if (S.sheet === "install") return renderInstallSheet();
  const l = S.leads.find(x => x.id === S.openId);
  if (!l){ shutSheet(); return; }
  const r = rate(l), qa = answers(l), st = stageOf(l), first = firstName(l.name);
  const na = nextAt(l);
  $("#pp-sheet").innerHTML = `
    <div class="pp-sheet-head">
      <button type="button" class="pp-back" data-act="close" aria-label="Back to leads">‹ Leads</button>
      ${stageChip(l)}
    </div>
    <h2 class="pp-sheet-name">${esc(l.name || "No name")}</h2>
    <p class="pp-sheet-sub">${EARLY.has(st) && !withUs(l) ? `<span class="pp-tier pp-${r.tier}">${r.label} lead</span> ` : ""}Came in ${esc(ago(l.at))} · ${esc(when(l.at))}${l.form ? ` · ${esc(l.form)}` : ""}</p>
    ${l.checkin ? askHtml(l, true) : ""}
    ${timerFor(l) ? `<p class="pp-note-line">${timerHtml(l, true)}</p>` : ""}
    ${readOnly() && (withUs(l) || !CLOSED.has(st)) ? `<div class="pp-teambox">
      <b>Team only</b>
      ${withUs(l) ? `<span>Mr Priceless has this lead. Give it to ${esc(S.client?.name || "the client")} to call: it goes to the top of their Call now as a new lead, out of Carmen's queue, and they get the new-lead alert and text.</span>
      <button type="button" class="pp-btn pp-btn-gold" data-act="give"${S.saving ? " disabled" : ""}>Give it to ${esc(S.client?.name || "them")} to call</button>` : `<span>Not a real lead? Disqualify it: it moves to Not qualified and comes off ${esc(S.client?.name || "the client")}'s Call now.</span>`}
      ${!CLOSED.has(st) ? `<button type="button" class="pp-btn pp-btn-dq" data-act="team-dq"${S.saving ? " disabled" : ""}>Disqualify this lead</button>` : ""}
    </div>` : ""}
    ${withUs(l) ? `<p class="pp-note-line us">The Mr Priceless team is calling ${esc(first)}${l.handover_reason === "client_no" ? " - you passed them to us" : ""}. If they get in touch with you, just update them here.</p>` : ""}

    ${l.phone ? `<div class="pp-actions">
      <a class="pp-btn pp-btn-call" href="${esc(telHref(l.phone))}" data-dial="${esc(l.id)}">☎ Call ${esc(first)}</a>
      <a class="pp-btn pp-btn-light" href="${esc(smsHref(l))}" data-text="${esc(l.id)}">✉ Text</a>
      ${l.email ? `<a class="pp-btn pp-btn-light" href="mailto:${esc(l.email)}">@ Email</a>` : ""}
    </div>
    <p class="pp-number">${esc(l.phone)}</p>`
    : `<p class="pp-warn">No phone number came through${l.email ? ` - email ${esc(first)} at <a href="mailto:${esc(l.email)}">${esc(l.email)}</a>` : ""}.</p>`}

    <section class="pp-block pp-told">
      <h3>What ${esc(first)} told us</h3>
      ${qa.length ? `<dl class="pp-qa">${qa.map(x => `<div><dt>${esc(x.q)}</dt><dd>${esc(x.a)}</dd></div>`).join("")}</dl>` : `<p class="pp-muted">No form answers came through with this lead.</p>`}
      ${l.scope ? `<dl class="pp-qa"><div><dt>The job</dt><dd>${esc(l.scope)}</dd></div></dl>` : ""}
      ${EARLY.has(st) && r.warn.length ? `<div class="pp-reasons">${r.warn.map(w => `<span class="pp-warnchip">! ${esc(w)}</span>`).join("")}</div>` : ""}
    </section>

    ${moveHtml(l)}

    <section class="pp-block pp-grid2 pp-details">
      ${l.address || l.city ? `<div><h3>Where</h3><p>${esc(l.address || l.city)}</p><a class="pp-link" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(l.address || l.city)}">Open in Maps</a></div>` : ""}
      ${(st === "site_visit" || st === "call_scheduled") && na ? `<div><h3>${st === "site_visit" ? "Site visit" : "Follow up"}</h3><p>${esc(when(na))}</p>${st === "call_scheduled" && t(na) > Date.now() ? `<small class="pp-muted">${esc(remindLine())}</small>` : ""}${calOn() ? `<small class="pp-muted">In your ${esc(S.cal.connected.name)}</small>` : `<a class="pp-link" target="_blank" rel="noopener" href="${esc(gcalHref(l, st, na))}">Add to my calendar</a>`}</div>` : ""}
      ${l.quote_amount ? `<div><h3>Quote</h3><p>${esc(money(l.quote_amount))}${l.quote_sent_at ? ` · sent ${esc(day(l.quote_sent_at))}` : ""}</p></div>` : ""}
      ${l.job_value ? `<div><h3>Job value</h3><p>${esc(money(l.job_value))}</p></div>` : ""}
      ${l.lost_reason && CLOSED.has(st) ? `<div><h3>Why</h3><p>${esc(l.lost_reason)}</p></div>` : ""}
      ${l.email ? `<div><h3>Email</h3><p><a href="mailto:${esc(l.email)}">${esc(l.email)}</a></p></div>` : ""}
      ${l.ad || l.campaign ? `<div><h3>The ad they saw</h3><p>${esc(l.ad || l.campaign)}</p></div>` : ""}
    </section>

    <details class="pp-block pp-fold"${S.drafts["note:" + l.id] ? " open" : ""}>
      <summary>Notes and history</summary>
      ${`<div class="pp-addnote"><textarea id="pp-newnote" rows="2" placeholder="Add a note - e.g. wants it done before Christmas">${esc(S.drafts["note:" + l.id] || "")}</textarea><button type="button" class="pp-btn pp-btn-light" data-act="save-note">Save note</button></div>`}
      ${historyHtml(l)}
    </details>`;
  calRefresh();
}
// Follow up reminders are texted to each app login's mobile (Account -> Settings) at the time picked.
function remindLine(){
  if (readOnly()) return `${S.client?.name || "They"} get${S.client?.name ? "s" : ""} a text at this time to follow up.`;
  return S.me?.phone ? "We'll text you at this time to follow up." : "Add your mobile under Account and we'll text you at this time.";
}
function followSaved(at, first){
  if (readOnly()) return `Saved. ${S.client?.name || "They"} get${S.client?.name ? "s" : ""} a text ${whenWords(at)} to follow up with ${first}.`;
  return S.me?.phone ? `Saved. We'll text you ${whenWords(at)} to follow up with ${first}.` : `Saved: follow up ${whenWords(at)}. Add your mobile under Account to get a text then.`;
}
// The few things that usually happen next, in plain words, for each stage.
const NEXT = {
  new: [["site_visit", "Booked a site visit"], ["call_scheduled", "Follow up later"], ["no_answer", "They didn't answer"], ["not_qualified", "Not a job for me"]],
  call_scheduled: [["site_visit", "Booked a site visit"], ["call_scheduled", "Change the follow up time"], ["no_answer", "They didn't answer"], ["not_qualified", "Not a job for me"]],
  site_visit: [["quote_to_send", "Been out - quote to do"], ["quote_sent", "Quote sent"], ["site_visit", "Change the visit time"], ["lost", "They're not going ahead"]],
  quote_to_send: [["quote_sent", "Quote sent"], ["lost", "They're not going ahead"]],
  quote_sent: [["won", "Won the job!"], ["lost", "Lost the job"]],
};
NEXT.no_answer = NEXT.new;
NEXT.nurture = NEXT.new;
function moveHtml(l){
  const st = stageOf(l), first = firstName(l.name), o = S.pick ? STAGE[S.pick] : null;
  const asking = S.askFor === l.id;
  const next = NEXT[st] || [];
  if (S.pick && !next.some(([k]) => k === S.pick)) S.more = true;
  const more = S.more || !next.length;
  const nextBtns = next.map(([k, label]) => `<button type="button" class="pp-next pp-stage-${STAGE[k].cls}${S.pick === k ? " picked" : ""}" data-pick="${k}">${esc(label)}</button>`).join("");
  const def = o?.when ? localInput(nextAt(l) && o.k === st ? nextAt(l) : (() => {
    const d = new Date(Date.now() + (o.k === "call_scheduled" ? 3 : 24) * 3600e3); d.setMinutes(0, 0, 0);
    // A follow up's reminder is texted at this time, so don't suggest the middle of the night: 9am instead.
    if (o.k === "call_scheduled" && (d.getHours() >= 19 || d.getHours() < 8)){ if (d.getHours() >= 19) d.setDate(d.getDate() + 1); d.setHours(9); }
    return d.toISOString();
  })()) : "";
  return `<section class="pp-block pp-move${asking ? " asking" : ""}" id="pp-move">
    <h3>${asking ? `How did it go with ${esc(first)}?` : "What happened?"}</h3>
    <p class="pp-muted pp-small">${next.length ? "Tap one. You can change it any time." : `${esc(first)} is at ${esc(STAGE[st].label)}. Need to change it?`}</p>
    ${next.length ? `<div class="pp-nexts">${nextBtns}</div>` : ""}
    ${next.length ? `<button type="button" class="pp-link pp-more" data-act="more-stages">${more ? "Hide other options" : "Something else"}</button>` : ""}
    ${more ? `<div class="pp-stages">${SHOWN_STAGES.map(s => `<button type="button" class="pp-stage pp-stage-${s.cls}${s.k === st ? " now" : ""}${S.pick === s.k ? " picked" : ""}" data-pick="${s.k}"><b>${esc(s.label)}</b><small>${s.k === st ? "Now" : esc(s.hint)}</small></button>`).join("")}</div>` : ""}
    ${o ? `<div class="pp-out-form">
      ${o.when ? `<label>${esc(o.when)}${o.whenNeeded ? "" : " <small>(optional)</small>"}<input type="datetime-local" id="pp-when" value="${esc(def)}"></label>${o.k === "call_scheduled" ? `<p class="pp-remind">${esc(remindLine())}</p>` : ""}<div class="pp-cal" id="pp-cal"></div>` : ""}
      ${o.job ? `<label>The job's address<input type="text" id="pp-addr" autocomplete="street-address" placeholder="e.g. 12 Kauri Road, Albany" value="${esc(S.drafts["addr:" + l.id] ?? (l.address || ""))}"></label>
      <label>What's the job? <small>(optional)</small><textarea id="pp-scope" rows="2" placeholder="e.g. New driveway, about 60m2, exposed aggregate">${esc(S.drafts["scope:" + l.id] ?? (l.scope || ""))}</textarea></label>` : ""}
      ${o.amount ? `<label>${esc(o.amount)} <small>(optional)</small><span class="pp-money"><i>$</i><input type="number" inputmode="decimal" min="0" step="1" id="pp-amount" value="${esc(o.k === "won" ? (l.job_value || l.quote_amount || "") : (l.quote_amount || ""))}" placeholder="0"></span></label>` : ""}
      ${o.reasons ? `<label>Why? <small>(optional)</small><select id="pp-reason"><option value="">Pick one</option>${o.reasons.map(x => `<option${l.lost_reason === x ? " selected" : ""}>${esc(x)}</option>`).join("")}</select></label>` : ""}
      <button type="button" class="pp-btn pp-btn-gold pp-btn-big" data-act="save-stage"${S.saving ? " disabled" : ""}>Next: add a note</button>
    </div>` : ""}
  </section>`;
}
function historyHtml(l){
  const items = [
    ...(l.notes || []).map(n => ({ at: n.at, who: n.by === "Mr Priceless" ? "Mr Priceless" : "You", what: n.stage ? `${STAGE[n.stage]?.label || n.stage}${n.amount != null ? ` · ${money(n.amount)}` : ""}${n.when ? ` · ${when(n.when)}` : ""}` : "Note", note: [n.reason, n.note].filter(Boolean).join(" - ") })),
    ...(l.log || []).filter(x => x.by !== "you").map(x => ({ at: x.at, who: "Mr Priceless", what: CALL_LABELS[x.outcome] || x.outcome, note: x.note })),
  ].filter(x => x.at).sort((a, b) => t(b.at) - t(a.at));
  if (!items.length) return `<p class="pp-muted">Nothing yet.</p>`;
  return `<ol class="pp-log">${items.map(x => `<li class="${x.who === "You" ? "" : "us"}"><b>${esc(x.what)}</b><span>${esc(when(x.at))} · ${esc(x.who)}</span>${x.note ? `<p>${esc(x.note)}</p>` : ""}</li>`).join("")}</ol>`;
}
function smsHref(l){
  const me = (S.me?.name || "").trim().split(/\s+/)[0];
  const biz = String(S.client?.name || "").replace(/\s+[-–|(].*$/, "").replace(/[,.]?\s+(ltd|limited)\.?$/i, "").trim();
  const msg = `Hi ${firstName(l.name)}, ${me ? `it's ${me} from ${biz}` : `${biz} here`}. Thanks for your enquiry${l.form ? ` about ${l.form.toLowerCase()}` : ""}! When's a good time for a quick call?`;
  return `sms:${String(l.phone || "").replace(/[^0-9+]/g, "")}${isIOS() ? "&" : "?"}body=${encodeURIComponent(msg)}`;
}
function gcalHref(l, st, at){
  const fmt = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const start = t(at), end = start + (st === "site_visit" ? 30 : 15) * 60e3;
  const what = st === "site_visit" ? `Site visit - ${l.name || "lead"}` : `Follow up - ${l.name || "lead"}`;
  const details = [l.phone ? `Phone: ${l.phone}` : "", ...answers(l).map(x => `${x.q} ${x.a}`)].filter(Boolean).join("\n");
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(what)}&dates=${fmt(start)}/${fmt(end)}&details=${encodeURIComponent(details)}&location=${encodeURIComponent(l.address || l.city || "")}`;
}

// Every outcome needs a note: a pop-up that won't save without one.
const NOTE_MIN = 3;
const NOTE_IDEAS = {
  new: ["Moved back to new"],
  no_answer: ["Left a voicemail", "Rang twice, no answer", "Sent them a text"],
  call_scheduled: ["Asked me to ring back", "Busy at work, call later", "Talking to their partner first"],
  site_visit: ["Booked in, they'll be home", "Meeting them on site", "Texted to confirm"],
  quote_to_send: ["Measured up, quote this week", "Need to price materials"],
  quote_sent: ["Emailed the quote", "Follow up in a few days"],
  won: ["Accepted the quote", "Paid a deposit", "Start date booked"],
  lost: ["Went with someone cheaper", "Not going ahead this year", "Stopped replying"],
  not_qualified: ["Job too small", "Outside my area", "Not my kind of work"],
  nurture: ["Tried 3 times, no answer", "Not ready yet", "Try again in a few months"],
};
function askNote(l, k){
  return new Promise((done) => {
    const o = STAGE[k], first = firstName(l.name);
    const el = document.createElement("div");
    el.className = "pp-notepop"; el.id = "pp-notepop";
    el.innerHTML = `<div class="pp-notepop-box" role="dialog" aria-modal="true" aria-labelledby="pp-notepop-h">
      <span class="pp-st pp-st-${o.cls}">${esc(o.label)}</span>
      <h2 id="pp-notepop-h">Add a note about ${esc(first)}</h2>
      <p>What happened? A quick line is fine - you need one to save.</p>
      <div class="pp-notepop-ideas">${(NOTE_IDEAS[k] || []).map(x => `<button type="button" data-idea="${esc(x)}">${esc(x)}</button>`).join("")}</div>
      <textarea id="pp-notepop-text" rows="3" placeholder="Type your note here">${esc(S.drafts[l.id] || "")}</textarea>
      <button type="button" class="pp-btn pp-btn-gold pp-btn-big" data-np="save" disabled>Save</button>
      <button type="button" class="pp-link" data-np="back">Go back</button>
    </div>`;
    document.body.appendChild(el);
    const ta = $("#pp-notepop-text", el), btn = $("[data-np=save]", el);
    const sync = () => { btn.disabled = ta.value.trim().length < NOTE_MIN; S.drafts[l.id] = ta.value; };
    const close = (v) => { el.parentNode?.removeChild(el); document.removeEventListener("keydown", key, true); done(v); };
    const key = (e) => { if (e.key === "Escape"){ e.stopPropagation(); close(null); } };
    document.addEventListener("keydown", key, true);
    ta.addEventListener("input", sync);
    el.addEventListener("click", (e) => {
      const idea = e.target.closest("[data-idea]");
      if (idea){ ta.value = ta.value.trim() ? `${ta.value.trim()}. ${idea.dataset.idea}` : idea.dataset.idea; sync(); ta.focus(); return; }
      const np = e.target.closest("[data-np]")?.dataset.np;
      if (np === "back") close(null);
      else if (np === "save"){ const v = ta.value.trim(); if (v.length < NOTE_MIN){ ta.focus(); return; } close(v); }
    });
    sync();
    setTimeout(() => ta.focus(), 30);
  });
}
// Stages with nothing else to ask (no time, amount or reason) go straight to the note.
const askNothing = (k) => { const o = STAGE[k]; return !o.when && !o.amount && !o.reasons; };
async function saveStage(){
  const l = S.leads.find(x => x.id === S.openId), o = S.pick ? STAGE[S.pick] : null;
  if (!l || !o || S.saving) return;
  const whenVal = $("#pp-when")?.value, amt = $("#pp-amount")?.value, reason = $("#pp-reason")?.value || null;
  if (o.whenNeeded && !whenVal){ toast(o.k === "site_visit" ? "Pick when the visit is." : "Pick when to follow up."); $("#pp-when")?.focus(); return; }
  // A follow up's reminder text goes at that time, so it can't be in the past.
  if (o.k === "call_scheduled" && new Date(whenVal).getTime() < Date.now() - 5 * 60e3){ toast("Pick a time that hasn't gone yet."); $("#pp-when")?.focus(); return; }
  const addr = o.job ? ($("#pp-addr")?.value || "").trim() : null, scope = o.job ? ($("#pp-scope")?.value || "").trim() : null;
  if (o.job && addr.length < 4){ toast("Add the job's address."); $("#pp-addr")?.focus(); return; }
  const at = whenVal ? new Date(whenVal).toISOString() : null;
  const amount = amt !== undefined && amt !== "" && !isNaN(Number(amt)) ? Number(amt) : null;
  const note = await askNote(l, o.k);
  if (!note) return;
  S.saving = true; renderSheet();
  try {
    await rpc("portal_update_lead", { p_lead: l.id, p_stage: o.k, p_note: note, p_when: at, p_amount: amount, p_reason: reason, ...(o.job ? { p_address: addr, p_scope: scope || null } : {}) });
    delete S.drafts["addr:" + l.id]; delete S.drafts["scope:" + l.id];
    const inCal = at && (o.k === "site_visit" || o.k === "call_scheduled") ? await calAdd(l) : null;
    const wasAsked = l.checkin;
    delete S.drafts[l.id];
    S.saving = false;
    await refreshAfterSave();
    toast(o.k === "no_answer" ? (stageOf(S.leads.find(x => x.id === l.id) || l) === "nurture" ? `Saved. That's 3 tries - ${firstName(l.name)} comes off your list for now.` : `Saved. ${firstName(l.name)} will come back up when it's time to call again.`)
      : o.k === "won" ? "Nice one! Job won."
      : o.k === "call_scheduled" && at ? `${followSaved(at, firstName(l.name))}${inCal ? ` Added to your ${inCal}.` : ""}`
      : `Saved: ${o.label}.${inCal ? ` Added to your ${inCal}.` : ""}`);
    closeSheet();
  } catch(e){
    S.saving = false; renderSheet();
    toast(e?.message && !/fetch|network/i.test(e.message) ? e.message : "Couldn't save that - check your internet and try again.");
    console.warn(e);
  }
}
// Team preview only: hand a lead Mr Priceless has (back) to the client to call (portal_give_to_client, sql/113).
async function giveToClient(){
  const l = S.leads.find(x => x.id === S.openId);
  if (!l || !readOnly() || S.saving) return;
  if (!confirm(`Give ${l.name || "this lead"} to ${S.client?.name || "the client"} to call?\n\nIt goes to the top of their Call now, comes out of Carmen's queue, and they get the new-lead alert and text.`)) return;
  S.saving = true; renderSheet();
  try {
    await rpc("portal_give_to_client", { p_lead: l.id });
    S.saving = false;
    await refreshAfterSave();
    toast(`${firstName(l.name)} is in ${S.client?.name || "their"}'s Call now.`);
    closeSheet();
  } catch(e){
    S.saving = false; renderSheet();
    toast(e?.message && !/fetch|network/i.test(e.message) ? e.message : "Couldn't do that - check your internet and try again.");
  }
}
// Team preview only: disqualify a client's lead (portal_team_sort 'disqualify', sql/113) - Max, 1 Dec 2026.
async function teamDisqualify(){
  const l = S.leads.find(x => x.id === S.openId);
  if (!l || !readOnly() || S.saving) return;
  if (!confirm(`Disqualify ${l.name || "this lead"}?\n\nIt moves to Not qualified ("Disqualified by Mr Priceless") and comes off ${S.client?.name || "the client"}'s Call now.`)) return;
  S.saving = true; renderSheet();
  try {
    await rpc("portal_team_sort", { p_leads: [l.id], p_action: "disqualify" });
    S.saving = false;
    await refreshAfterSave();
    toast(`${firstName(l.name)} is disqualified.`);
    closeSheet();
  } catch(e){
    S.saving = false; renderSheet();
    toast(e?.message && !/fetch|network/i.test(e.message) ? e.message : "Couldn't do that - check your internet and try again.");
  }
}
async function saveNote(){
  const l = S.leads.find(x => x.id === S.openId), el = $("#pp-newnote");
  const note = (el?.value || "").trim();
  if (!l || !note) return toast("Type a note first.");
  try {
    await rpc("portal_update_lead", { p_lead: l.id, p_stage: null, p_note: note, p_when: null, p_amount: null, p_reason: null });
    delete S.drafts["note:" + l.id];
    await refreshAfterSave();
    toast("Note saved.");
    renderSheet();
  } catch(e){ toast("Couldn't save that - try again."); }
}
async function passToUs(id){
  const l = S.leads.find(x => x.id === id);
  if (!l) return;
  try {
    const r = await rpc("portal_checkin", { p_lead: id, p_answer: "no" });
    await refreshAfterSave();
    toast(r?.again_at ? `OK - ${firstName(l.name)} will come back for one last call on ${dayWords(r.again_at)}.` : `Done - our team will follow ${firstName(l.name)} up for you.`);
    if (S.sheet) closeSheet(); else render();
  } catch(e){ toast("Couldn't save that - try again."); }
}
async function refreshAfterSave(){
  try { S.leads = await rpc("portal_leads", { ...clientArg(), p_days: 400 }) || S.leads; } catch(e){}
}

/* ───────── phone alerts ───────── */
function b64uToBytes(s){
  const p = s.replace(/-/g, "+").replace(/_/g, "/"), bin = atob(p + "===".slice((p.length + 3) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
async function checkAlerts(){
  if (readOnly()){ S.alerts = "team"; return; }
  if (DEMO){ S.alerts = "unsupported"; return; }
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)){
    S.alerts = isIOS() && !installed() ? "install" : "unsupported"; return;
  }
  if (isIOS() && !installed()){ S.alerts = "install"; return; }
  if (Notification.permission === "denied"){ S.alerts = "denied"; return; }
  try {
    S.swReg = S.swReg || await navigator.serviceWorker.register("sw.js", { scope: "./" });
    const sub = await S.swReg.pushManager.getSubscription();
    S.alerts = sub && Notification.permission === "granted" ? "on" : "off";
    // Keep the server's copy fresh (it can change, e.g. after a browser update).
    if (sub && S.alerts === "on" && sb) rpc("portal_save_push", { p_sub: { ...sub.toJSON(), ua: navigator.userAgent } }).catch(() => {});
  } catch(e){ console.warn(e); S.alerts = "off"; }
}
async function turnOnAlerts(){
  if (readOnly()) return toast("Preview only.");
  if (!S.me.push_key && sb) return toast("Phone alerts are still being set up on our side - try again in a few minutes.");
  try {
    const p = await Notification.requestPermission();
    if (p !== "granted"){ S.alerts = p === "denied" ? "denied" : "off"; renderSheet(); render(); return toast("Alerts are off. You can switch them on in your phone's settings."); }
    S.swReg = S.swReg || await navigator.serviceWorker.register("sw.js", { scope: "./" });
    await navigator.serviceWorker.ready;
    let sub = await S.swReg.pushManager.getSubscription();
    if (!sub && sb) sub = await S.swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(S.me.push_key) });
    if (sub && sb) await rpc("portal_save_push", { p_sub: { ...sub.toJSON(), ua: navigator.userAgent } });
    S.alerts = "on";
    toast("Alerts are on. You'll get a notification the moment a new lead comes in.");
    if (S.sheet === "alerts") closeSheet(); else render();
  } catch(e){
    console.warn(e);
    toast("Couldn't turn alerts on here. Make sure you opened the app from your home screen, then try again.");
  }
}
function renderAlertsSheet(){
  const ios = isIOS(), android = /Android/i.test(navigator.userAgent);
  const st = S.alerts;
  let steps = "";
  if (st === "install" || (ios && !installed())){
    steps = `<ol class="pp-install">
      <li><b>Tap the Share button</b><span>The square with an arrow, at the bottom of Safari (or top right on an iPad).</span></li>
      <li><b>Tap "Add to Home Screen"</b><span>Scroll down the list if you can't see it. Then tap Add.</span></li>
      <li><b>Open "My Leads" from your home screen</b><span>It's the gold P icon. Sign in, then tap Turn on alerts.</span></li>
    </ol><p class="pp-muted pp-small">iPhones only send website alerts to apps added to the home screen. It's a one-off.</p>`;
  } else if (st === "denied"){
    steps = `<p>Alerts are blocked for this app. ${ios ? "Open Settings → Notifications → My Leads and switch on Allow Notifications." : android ? "Tap the lock next to the address (or hold the app icon → App info) → Notifications → Allow." : "Click the lock next to the address bar → Notifications → Allow."} Then come back and tap Turn on alerts.</p>
      <button type="button" class="pp-btn pp-btn-gold pp-btn-big" data-act="alerts-on">Turn on alerts</button>`;
  } else if (st === "unsupported"){
    steps = `<p>This browser can't show alerts. On your phone, open the portal in ${ios ? "Safari" : "Chrome"} and add it to your home screen.</p>`;
  } else if (st === "on"){
    steps = `<p class="pp-ok-big">✓ Alerts are on for this ${isPhone() ? "phone" : "computer"}.</p><p class="pp-muted">Turn them on on each phone or computer you use.</p>`;
  } else {
    steps = `${android && S.installEvt && !installed() ? `<div class="pp-step"><b>1. Put it on your home screen</b><span>So your leads are one tap away, like any other app.</span><button type="button" class="pp-btn pp-btn-light" data-act="install">Add to home screen</button></div>` : ""}
      <div class="pp-step"><b>${android && S.installEvt && !installed() ? "2. " : ""}Allow notifications</b><span>Tap below, then tap Allow.</span>
      <button type="button" class="pp-btn pp-btn-gold pp-btn-big" data-act="alerts-on">Turn on alerts</button></div>`;
  }
  $("#pp-sheet").innerHTML = `
    <div class="pp-sheet-head"><button type="button" class="pp-back" data-act="close">‹ Back</button></div>
    <h2 class="pp-sheet-name">Lead alerts on your phone</h2>
    <p class="pp-sheet-sub">Get a notification the second a new lead comes in, and a nudge when one needs you - even when the app is closed.</p>
    <section class="pp-block">${steps}</section>
    ${S.me.phone ? "" : `<section class="pp-block"><h3>Backup: a text</h3><p class="pp-muted pp-small">If an alert can't reach you, we'll text this number instead.</p>
      <div class="pp-addnote"><input type="tel" id="pp-phone2" placeholder="Your mobile, e.g. 021 123 4567" autocomplete="tel"><button type="button" class="pp-btn pp-btn-light" data-act="save-phone2">Save</button></div></section>`}`;
}


/* ───────── their calendar (Google / Outlook, one click) ───────── */
// The client-portal function does the signing in and talks to Google /
// Microsoft (calendar.ts); here: the Account buttons, the day's calendar and
// free times while picking a visit / call time, and adding bookings to it.
async function calFn(action, extra = {}){
  if (!sb) return demoCal(action, extra);
  const { data, error } = await sb.functions.invoke("client-portal", { body: { action, ...extra } });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data;
}
async function loadCal(){
  if (readOnly()){ S.cal = null; return; }
  try { S.cal = await calFn("calendar_status"); } catch(e){ S.cal = null; }
}
const calOn = () => !!(S.cal?.connected && !S.cal.connected.error);
async function calConnect(provider){
  try {
    const r = await calFn("calendar_connect", { provider });
    if (r?.url){ location.href = r.url; return; }
    await loadCal(); render(); toast("Calendar connected.");
  } catch(e){ toast(e.message || "Couldn't start that - try again."); }
}
async function calDisconnect(){
  if (!confirm("Disconnect your calendar? The app will stop showing it and stop adding bookings to it.")) return;
  try { await calFn("calendar_disconnect"); await loadCal(); render(); toast("Calendar disconnected."); }
  catch(e){ toast("Couldn't do that - try again."); }
}
function calSettingsHtml(){
  const c = S.cal;
  if (!c || (!c.offer?.google && !c.offer?.microsoft && !c.connected)) return "";
  const btns = `${c.offer?.google ? `<button type="button" class="pp-btn pp-btn-light pp-calbtn" data-cal-connect="google"><b class="g">G</b> Connect Google Calendar</button>` : ""}
    ${c.offer?.microsoft ? `<button type="button" class="pp-btn pp-btn-light pp-calbtn" data-cal-connect="microsoft"><b class="o">O</b> Connect Outlook</button>` : ""}`;
  return `<section class="pp-block pp-calset">
    <h3>Your calendar</h3>
    ${c.connected ? (c.connected.error
      ? `<p class="pp-warn">Your ${esc(c.connected.name)} connection stopped working. Connect it again to keep seeing your free times.</p><div class="pp-calbtns">${btns}</div>`
      : `<p><b class="pp-ok">✓ Connected:</b> ${esc(c.connected.name)}${c.connected.account ? ` · ${esc(c.connected.account)}` : ""}</p>
         <p class="pp-muted pp-small">When you book a site visit or a call, you'll see that day's calendar and your free times, and the booking goes straight into your calendar.</p>
         <button type="button" class="pp-link" data-act="cal-disconnect">Disconnect</button>`)
    : `<p class="pp-muted pp-small">Connect your calendar to see your free times when you book a site visit or a call. Bookings go straight into it.</p><div class="pp-calbtns">${btns}</div>`}
  </section>`;
}
// While a time is being picked: a week view of their calendar (arrows to go
// further ahead; tap a day or a spot in it to pick the time), then the chosen
// day in detail with any clash and its free times.
const CAL_WEEKS = {};         // monday key -> events for that week (or a promise)
const CAL_H0 = 7, CAL_H1 = 19; // the hours the week view shows
const dKey = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
function mondayOf(dt){ const x = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }
function weekEvents(mon){
  const k = dKey(mon);
  if (!CAL_WEEKS[k]){
    const to = new Date(mon); to.setDate(to.getDate() + 7);
    CAL_WEEKS[k] = calFn("calendar_day", { from: mon.toISOString(), to: to.toISOString() })
      .then(r => (CAL_WEEKS[k] = r.events || []))
      .catch(e => { delete CAL_WEEKS[k]; throw e; });
  }
  return Promise.resolve(CAL_WEEKS[k]);
}
const onDay = (evs, day) => { const a = +day, b = a + 86400e3; return evs.filter(e => t(e.start) < b && t(e.end) > a); };
async function calRefresh(){
  const box = $("#pp-cal"), input = $("#pp-when");
  if (!box || !input) return;
  const o = S.pick ? STAGE[S.pick] : null;
  if (!calOn()){
    box.innerHTML = S.cal && (S.cal.offer?.google || S.cal.offer?.microsoft) && !readOnly()
      ? `<button type="button" class="pp-link" data-act="cal-go">Connect your calendar</button> <span class="pp-muted pp-small">to see your free times here.</span>` : "";
    return;
  }
  const v = input.value;
  const chosen = v ? new Date(v) : null;
  const chosenDay = chosen ? new Date(chosen.getFullYear(), chosen.getMonth(), chosen.getDate()) : null;
  const thisMon = mondayOf(new Date());
  if (!S.calWeek || (chosen && S.calWeekFor !== v)){ S.calWeek = mondayOf(chosen || new Date()); S.calWeekFor = v; }
  if (+S.calWeek < +thisMon) S.calWeek = thisMon;
  const mon = S.calWeek, sun = new Date(mon); sun.setDate(sun.getDate() + 6);
  const wkLabel = `${mon.toLocaleDateString("en-NZ", { day: "numeric", month: "short" })} - ${sun.toLocaleDateString("en-NZ", { day: "numeric", month: "short" })}`;
  let wk, dayEvs = [];
  if (!Array.isArray(CAL_WEEKS[dKey(mon)])) box.innerHTML = `<div class="pp-week loading"><p class="pp-muted pp-small">Checking your calendar for ${esc(wkLabel)}…</p></div>`;
  try {
    wk = await weekEvents(mon);
    if (chosenDay) dayEvs = onDay(await weekEvents(mondayOf(chosenDay)), chosenDay);
  } catch(e){ box.innerHTML = `<p class="pp-muted pp-small">Couldn't read your calendar just now.</p>`; await loadCal(); return; }
  if (!$("#pp-cal") || $("#pp-when")?.value !== v || S.calWeek !== mon) return; // moved on while it loaded
  const mins = o?.k === "site_visit" ? 30 : 15, span = (CAL_H1 - CAL_H0) * 3600e3;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const pos = (ms, day) => Math.max(0, Math.min(100, (ms - +day - CAL_H0 * 3600e3) / span * 100));
  const hm = (iso) => new Date(iso).toLocaleTimeString("en-NZ", { hour: "numeric", minute: "2-digit" });
  const cols = [...Array(7)].map((_, i) => {
    const day = new Date(mon); day.setDate(day.getDate() + i);
    const evs = onDay(wk, day), past = +day < +today, sel = chosenDay && +day === +chosenDay;
    const blocks = evs.filter(e => !e.allDay).map(e => {
      const top = pos(t(e.start), day), bot = pos(t(e.end), day);
      return bot > top ? `<i style="top:${top}%;height:${Math.max(3, bot - top)}%" title="${esc(hm(e.start))} ${esc(e.title)}"></i>` : "";
    }).join("");
    const pick = sel && chosen ? `<em style="top:${pos(+chosen, day)}%;height:${Math.max(2, mins * 60e3 / span * 100)}%"></em>` : "";
    return `<button type="button" class="pp-wk-col${past ? " past" : ""}${sel ? " sel" : ""}${+day === +today ? " today" : ""}" data-wkday="${dKey(day)}"${past ? " disabled" : ""}>
      <span class="pp-wk-d"><b>${day.toLocaleDateString("en-NZ", { weekday: "short" })}</b>${day.getDate()}</span>
      ${evs.some(e => e.allDay) ? `<span class="pp-wk-all"></span>` : ""}
      <span class="pp-wk-body">${blocks}${pick}</span>
      <span class="pp-wk-n">${evs.length ? `${evs.length} on` : "free"}</span>
    </button>`;
  }).join("");
  let detail = "";
  if (chosenDay){
    const timed = dayEvs.filter(e => !e.allDay);
    const clash = timed.filter(e => t(e.start) < +chosen + mins * 60e3 && t(e.end) > +chosen);
    const free = [], step = mins === 60 ? 1 : 0.5;
    for (let h = CAL_H0; h + mins / 60 <= CAL_H1 && free.length < 12; h += step){
      const s = new Date(chosenDay); s.setHours(Math.floor(h), h % 1 ? 30 : 0, 0, 0);
      const e = +s + mins * 60e3;
      if (+s < Date.now() + 15 * 60e3) continue;
      if (timed.some(x => t(x.start) < e && t(x.end) > +s)) continue;
      free.push(s);
    }
    const dayName = chosenDay.toLocaleDateString("en-NZ", { weekday: "long", day: "numeric", month: "short" });
    detail = `<div class="pp-calday">
      <b>${esc(dayName)}</b>
      ${dayEvs.length ? `<ul>${dayEvs.map(e => `<li class="${clash.includes(e) ? "clash" : ""}"><span>${e.allDay ? "All day" : `${esc(hm(e.start))} - ${esc(hm(e.end))}`}</span>${esc(e.title)}</li>`).join("")}</ul>` : `<p class="pp-muted pp-small">Nothing in your calendar that day.</p>`}
      ${clash.length ? `<p class="pp-clash">That clashes with ${esc(clash[0].title)}.</p>` : ""}
      ${free.length ? `<div class="pp-free"><span>Free times:</span>${free.map(s => `<button type="button" data-free="${localInput(s.toISOString())}" class="${Math.abs(+s - +chosen) < 60e3 ? "on" : ""}">${esc(s.toLocaleTimeString("en-NZ", { hour: "numeric", minute: "2-digit" }))}</button>`).join("")}</div>` : `<p class="pp-muted pp-small">No free ${mins === 60 ? "hour" : "slot"} between 7am and 7pm that day.</p>`}
    </div>`;
  }
  box.innerHTML = `<div class="pp-week">
      <div class="pp-wk-head">
        <button type="button" class="pp-wk-nav" data-wk="-1"${+mon <= +thisMon ? " disabled" : ""} aria-label="Week before">‹</button>
        <b>${+mon === +thisMon ? "This week" : esc(wkLabel)}</b><small>${+mon === +thisMon ? esc(wkLabel) : ""}</small>
        <button type="button" class="pp-wk-nav" data-wk="1" aria-label="Next week">›</button>
      </div>
      <div class="pp-wk-grid">${cols}</div>
      <p class="pp-wk-hint">7am - 7pm. Tap a day, or a spot in it, to pick that time.</p>
    </div>${detail}`;
  // Fetch next week quietly so the arrow is instant.
  const next = new Date(mon); next.setDate(next.getDate() + 7); weekEvents(next).catch(() => {});
}
// Tapping the week view: a day (keeps the time) or a spot in a day (that time).
function calWeekClick(e){
  const nav = e.target.closest("[data-wk]");
  if (nav){ const m = new Date(S.calWeek); m.setDate(m.getDate() + Number(nav.dataset.wk) * 7); S.calWeek = m; calRefresh(); return true; }
  const col = e.target.closest("[data-wkday]");
  if (!col || col.disabled) return false;
  const input = $("#pp-when"); if (!input) return true;
  const body = col.querySelector(".pp-wk-body"), r = body.getBoundingClientRect();
  let hh, mm;
  if (e.clientY >= r.top && e.clientY <= r.bottom){
    const h = CAL_H0 + (e.clientY - r.top) / r.height * (CAL_H1 - CAL_H0);
    const half = Math.round(h * 2) / 2;
    hh = Math.min(CAL_H1 - 1, Math.floor(half)); mm = half % 1 ? 30 : 0;
  } else {
    const cur = input.value ? input.value.slice(11, 16) : "09:00";
    [hh, mm] = cur.split(":").map(Number);
  }
  input.value = `${col.dataset.wkday}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  S.calWeekFor = input.value;
  calRefresh();
  return true;
}
// After saving a visit / call: put it in their calendar.
async function calAdd(l){
  if (!calOn() || readOnly()) return null;
  try { const r = await calFn("calendar_add", { lead_id: l.id }); return r?.ok ? (r.name || S.cal.connected.name) : null; }
  catch(e){ console.warn(e); await loadCal(); return null; }
}
// Demo mode: a pretend Google Calendar.
let demoCalConn = null;
async function demoCal(action, extra){
  if (action === "calendar_status") return { offer: { google: true, microsoft: true }, connected: demoCalConn };
  if (action === "calendar_connect"){ demoCalConn = { provider: extra.provider, name: extra.provider === "google" ? "Google Calendar" : "Outlook", account: "client@example.com", error: null }; return { demo: true }; }
  if (action === "calendar_disconnect"){ demoCalConn = null; return { ok: true }; }
  if (action === "calendar_day"){
    const events = [], from = new Date(extra.from), to = new Date(extra.to);
    for (let d = new Date(from); d < to; d.setDate(d.getDate() + 1)){
      const at = (h, mi) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, mi).toISOString(), n = d.getDate() % 3, dow = d.getDay();
      if (dow === 0) continue;
      if (dow === 6){ events.push({ title: "Kids' footy", start: at(8, 0), end: at(10, 0), allDay: false }); continue; }
      events.push({ title: n ? "Pour - Smith driveway" : "Boxing - Rata St", start: at(7, 0), end: at(n ? 11 : 9, 30), allDay: false });
      if (n !== 1) events.push({ title: "Lunch with supplier", start: at(12, 30), end: at(13, 0), allDay: false });
      events.push({ title: "Quote - " + ["Kauri Rd", "Bay View", "Main St"][n], start: at(14 + n, 0), end: at(15 + n, 30), allDay: false });
    }
    return { events };
  }
  if (action === "calendar_add") return { ok: true, name: demoCalConn?.name };
  return {};
}

/* ───────── reports ─────────
   Every fortnightly report we've sent them (the numbers saved when the team
   made it), plus their lifetime results in big, plain numbers: what a lead,
   a quote and a job have cost them, what they've won and the profit. Built
   for busy owners: big type, plain words, nothing to work out. */
function rpNum(v){ const n = Number(v); return v == null || v === "" || !isFinite(n) ? null : n; }
const rpShort = (d) => new Date(String(d).slice(0, 10) + "T12:00:00").toLocaleDateString("en-NZ", { day: "numeric", month: "short" });
function rpLife(){
  const R = S.reports || { reports: [], lifetime: {} }, L = R.lifetime || {}, reps = R.reports || [];
  // One report per month counts towards the totals (later reports in a month carry the month to date).
  const perMonth = new Map();
  reps.forEach(r => { const ym = String(r.to).slice(0, 7); if (!perMonth.has(ym)) perMonth.set(ym, r); });
  const months = [...perMonth.values()];
  const sumOf = (k) => months.reduce((t, r) => t + (rpNum(r[k]) || 0), 0);
  const latest = reps[0] || null;
  const spend = Math.max(rpNum(L.ad_spend) || 0, rpNum(latest?.ad_spend_to_date) || 0, sumOf("ad_spend"));
  const leads = Math.max(rpNum(L.leads) || 0, rpNum(L.ad_leads) || 0, sumOf("enquiries"));
  const quotes = Math.max(rpNum(L.quotes) || 0, sumOf("quoted"), Number(S.client?.quotes_sent) || 0);
  const jobs = Math.max(rpNum(L.jobs) || 0, sumOf("jobs"));
  const revenue = Math.max(rpNum(L.job_value) || 0, rpNum(latest?.revenue_to_date) || 0, sumOf("revenue"));
  const profit = rpNum(latest?.profit_to_date);
  const invested = rpNum(latest?.invested_to_date);
  const per = (n) => spend && n ? spend / n : null;
  return { spend, leads, quotes, jobs, revenue, profit, invested, cpl: per(leads), cpq: per(quotes), cpa: per(jobs), latest, reps };
}
function renderReports(){
  const el = $("#pp-reports");
  if (!S.reports){ el.innerHTML = `<div class="pp-empty">Loading your reports…</div>`; return; }
  const x = rpLife(), c = S.client;
  const next = nextReport(c);
  const back = x.invested && x.revenue ? x.revenue / x.invested : null;
  const tile = (label, value, help, cls = "") => `<div class="rp-tile ${cls}"><span>${label}</span><b>${value}</b><small>${help}</small></div>`;
  el.innerHTML = `
    <div class="pp-hero"><div><h1>Your results</h1><p>Everything since you started with us${c.since ? ` in ${esc(new Date(c.since).toLocaleDateString("en-NZ", { month: "long", year: "numeric" }))}` : ""}.</p></div></div>
    <section class="rp-big">
      <div class="rp-big-main">
        <span>${x.profit != null ? "Profit from your leads so far" : "Work you've won from your leads"}</span>
        <b>${x.profit != null ? money(x.profit) : x.revenue ? money(x.revenue) : "$0"}</b>
        <p>${x.jobs ? `${num(x.jobs)} job${x.jobs === 1 ? "" : "s"} won${x.revenue && x.profit != null ? ` · ${money(x.revenue)} of work` : ""}` : "Your first job won will show here."}${back && back >= 1 ? ` · <em>${back.toFixed(1)}x back on what you've put in</em>` : ""}</p>
      </div>
      <div class="rp-big-side">
        <div><span>Leads</span><b>${num(x.leads)}</b></div>
        <div><span>Quotes</span><b>${num(x.quotes)}</b></div>
        <div><span>Jobs won</span><b>${num(x.jobs)}</b></div>
      </div>
    </section>
    <div class="rp-tiles">
      ${tile("Cost per lead", x.cpl != null ? money(x.cpl) : "-", "What each enquiry cost you")}
      ${tile("Cost per quote", x.cpq != null ? money(x.cpq) : "-", "What each quote cost you")}
      ${tile("Cost per job won", x.cpa != null ? money(x.cpa) : "-", "What each new job cost you", "gold")}
      ${tile("Spent on ads", x.spend ? money(x.spend) : "-", "Since your ads started")}
    </div>
    <h2 class="rp-h">Your fortnightly reports</h2>
    ${x.reps.length ? `<div class="rp-list">${x.reps.map((r, i) => {
      const cpl = rpNum(r.ad_spend) && rpNum(r.enquiries) ? r.ad_spend / r.enquiries : null;
      const did = String(r.did || "").split("\n").map(s => s.trim()).filter(Boolean);
      const nxt = (r.next || []).map(s => String(s).trim()).filter(Boolean);
      return `<details class="rp-card"${i === 0 ? " open" : ""}>
        <summary>
          <span class="rp-card-no">${r.number ? `Report ${esc(r.number)}` : "Report"}${i === 0 ? ` <i>Latest</i>` : ""}</span>
          <b>${esc(rpShort(r.from))} – ${esc(rpShort(r.to))}</b>
          <span class="rp-card-chev" aria-hidden="true">›</span>
        </summary>
        <div class="rp-card-body">
          <div class="rp-nums">
            <div><b>${num(rpNum(r.enquiries))}</b><span>Leads</span></div>
            <div><b>${num(rpNum(r.quoted) ?? rpNum(r.quotes_booked))}</b><span>Quotes</span></div>
            <div><b>${num(rpNum(r.jobs))}</b><span>Jobs won</span></div>
            <div><b>${rpNum(r.revenue) != null ? money(r.revenue) : "-"}</b><span>Work won</span></div>
          </div>
          ${r.summary ? `<p class="rp-summary">${esc(r.summary)}</p>` : ""}
          ${did.length ? `<h4>What we did</h4><ul class="rp-ticks">${did.map(s => `<li>${esc(s)}</li>`).join("")}</ul>` : ""}
          ${nxt.length ? `<h4>What's next</h4><ul class="rp-next">${nxt.map(s => `<li>${esc(s)}</li>`).join("")}</ul>` : ""}
          <p class="rp-foot">Month to date: ${rpNum(r.ad_spend) != null ? `${money(r.ad_spend)} on ads` : "ad spend not in"}${cpl != null ? ` · ${money(cpl)} a lead` : ""}</p>
        </div>
      </details>`; }).join("")}</div>`
      : `<div class="pp-empty">Your first report lands ${next ? esc(new Date(next).toLocaleDateString("en-NZ", { timeZone: NZ_TZ, weekday: "long", day: "numeric", month: "long" })) : "in your first two weeks"}. We'll show every one here.</div>`}
    ${x.reps.length && next ? `<p class="pp-muted pp-small rp-nextline">Next report: <b>${esc(new Date(next).toLocaleDateString("en-NZ", { timeZone: NZ_TZ, weekday: "long", day: "numeric", month: "long" }))}</b></p>` : ""}`;
}

/* ───────── account ───────── */
function nextReport(c){
  const fourteen = 14 * 86400e3;
  if (c.report_anchor){
    let d = new Date(c.report_anchor + "T09:00:00").getTime();
    while (d < Date.now() - 86400e3) d += fourteen;
    return new Date(d).toISOString();
  }
  if (c.last_report_at) return new Date(t(c.last_report_at) + fourteen).toISOString();
  return null;
}
function renderAccount(){
  const el = $("#pp-account"), c = S.client;
  // Their account manager, from our Team page (portal_me looks them up).
  const m = { name: c.manager_name || "Your account manager", email: c.manager_email || "" };
  const stage = { onboarding: "Getting set up", quote_guarantee: "Quote guarantee", live: "Ads live", finished: "Finished" }[c.stage] || "Ads live";
  const next = nextReport(c);
  const qg = c.stage === "quote_guarantee" && c.quote_target;
  const pct = qg ? Math.min(100, Math.round((Number(c.quotes_sent) || 0) / c.quote_target * 100)) : 0;
  const alertsTxt = { on: `<b class="pp-ok">On</b>`, denied: "<small>Blocked</small>", unsupported: "<small>Not on this browser</small>" }[S.alerts];
  el.innerHTML = `
    <div class="pp-hero"><div><h1>${esc(c.name)}</h1><p>Working with Mr Priceless since ${esc(new Date(c.since).toLocaleDateString("en-NZ", { month: "long", year: "numeric" }))}.</p></div></div>
    <div class="pp-cards">
      <div class="pp-card"><span>Where we're at</span><b>${esc(stage)}</b>
        ${qg ? `<div class="pp-bar"><i style="width:${pct}%"></i></div><small>${num(c.quotes_sent || 0)} of ${num(c.quote_target)} quotes delivered</small>` : ""}
        ${c.ads_since ? `<small>Ads running since ${esc(day(c.ads_since))}</small>` : ""}</div>
      <div class="pp-card"><span>Your next report</span><b>${next ? esc(new Date(next).toLocaleDateString("en-NZ", { timeZone: NZ_TZ, weekday: "short", day: "numeric", month: "short" })) : "We'll let you know"}</b>
        ${c.last_report_at ? `<small>Last one ${esc(day(c.last_report_at))}</small>` : "<small>Every two weeks</small>"}</div>
      ${c.monthly_ad_spend ? `<div class="pp-card"><span>Ad budget</span><b>${money(c.monthly_ad_spend)}<small> / month</small></b></div>` : ""}
      ${c.services ? `<div class="pp-card"><span>What we do for you</span><p>${esc(c.services)}</p></div>` : ""}
    </div>
    <section class="pp-block pp-manager">
      <h3>Your account manager</h3>
      <div><b>${esc(m.name)}</b>${m.email ? `<a class="pp-btn pp-btn-light" href="mailto:${esc(m.email)}?subject=${encodeURIComponent(c.name)}">Email ${esc(c.manager_name ? m.name.split(" ")[0] : "them")}</a>` : ""}</div>
    </section>
    <section class="pp-block">
      <h3>How your leads work</h3>
      ${c.client_calls ? `<ol class="pp-steps"><li>A lead fills in the form on your ad. It shows up here straight away, and your phone gets an alert.</li><li>Call them - the best ones are at the top of To do, with everything they told us.</li><li>Move each lead along as it goes: follow up, site visit, quote sent, job won. Pick Follow up and a time and we'll text you a reminder then.</li><li>Can't reach someone? Tap Didn't answer. They come back up the next day for a 2nd call, then a week later for one last try. Still no answer after that? They move to Nurture in your Pipeline.</li></ol>`
        : `<ol class="pp-steps"><li>A lead fills in the form on your ad.</li><li>Our team rings them fast and books them in with you.</li><li>You take it from there here: site visit, quote sent, job won.</li></ol>`}
    </section>
    ${calSettingsHtml()}
    <section class="pp-block pp-settings">
      <h3>Settings</h3>
      ${readOnly() ? `<p class="pp-muted">Settings are the client's own - not shown in the team preview.</p>` : `
      ${ALERTS_PAUSED ? "" : `<div class="pp-row"><span>Alerts on this ${isPhone() ? "phone" : "computer"}</span>${alertsTxt || `<button type="button" class="pp-btn pp-btn-gold" data-act="alerts-setup">Set up</button>`}</div>`}
      <label class="pp-switch"><input type="checkbox" id="pp-notify"${S.me.notify_new_leads ? " checked" : ""}><span>Also email me each new lead</span></label>
      <div class="pp-row pp-phone-row"><span>Text me new leads, my 9am and 3pm leads to call, and my follow up reminders</span>
        <span class="pp-addnote"><input type="tel" id="pp-phone" value="${esc(S.me.phone || "")}" placeholder="Your mobile" autocomplete="tel"><button type="button" class="pp-btn pp-btn-light" data-act="save-phone">Save</button></span></div>
      <div class="pp-row"><span>Signed in as ${esc(S.me.email || "")}</span><button type="button" class="pp-btn pp-btn-light" data-act="signout">Sign out</button></div>
      <button type="button" class="pp-link" data-act="change-pw">Change my password</button>`}
    </section>`;
}
async function savePhone(input){
  const v = (input?.value || "").trim();
  if (v && v.replace(/\D/g, "").length < 8) return toast("That number looks too short.");
  try { await rpc("portal_set_settings", { p_notify: null, p_phone: v }); S.me.phone = v.replace(/[^\d+]/g, "") || null; toast(v ? "Saved - your texts will come to this number." : "Number removed - no more texts."); render(); }
  catch(e){ toast("Couldn't save that - try again."); }
}

/* ───────── events ───────── */
function bind(){
  bindBoardDrag();
  if (DEMO){
    // The demo never rings or texts anyone: it says what would happen, then
    // carries on like the real thing (a Call opens "How did it go?").
    document.addEventListener("click", (e) => {
      const a = e.target.closest('a[href^="tel:"], a[href^="sms:"], a[href^="mailto:"]');
      if (!a) return;
      e.preventDefault();
      const l = S.leads.find(x => x.id === (a.dataset.dial || a.dataset.text || S.openId)), who = l ? firstName(l.name) : "them";
      const kind = a.getAttribute("href").split(":")[0];
      toast(kind === "tel" ? `In your app this rings ${who} straight away.` : kind === "sms" ? `In your app this opens a text to ${who}, ready to send.` : `In your app this opens an email to ${who}.`);
    }, true);
    // From the demo page around the phone: "See a new lead come in".
    addEventListener("message", (e) => { if (e.origin === location.origin && e.data?.mpDemo === "new-lead") demoNewLead(); });
  }
  document.addEventListener("click", async (e) => {
    // The click that ends a drag isn't a tap.
    if (Date.now() - DRAG.ended < 400){ e.preventDefault(); return; }
    const card = e.target.closest(".pp-bcard");
    if (card && !e.target.closest("a, button")){ openLead(card.dataset.card); return; }
    const tab = e.target.closest("[data-tab]");
    if (tab){ S.tab = tab.dataset.tab; render(); window.scrollTo(0, 0); return; }
    const v = e.target.closest("[data-view]");
    if (v){ S.view = v.dataset.view; store.set("mpp_view", S.view); render(); return; }
    const dial = e.target.closest("[data-dial]");
    if (dial){
      // The phone app opens; when they come back, ask how it went.
      const id = dial.dataset.dial;
      S.askFor = id; S.dialledAt = Date.now(); S.pendingAsk = id;
      if (!readOnly()) rpc("portal_log_call", { p_lead: id, p_outcome: "dialled" }).catch(() => {});
      if (!isPhone() || DEMO) setTimeout(() => { if (S.openId !== id) openLead(id, { ask: true }); else { S.askFor = id; renderSheet(); } }, 600);
      return;
    }
    const txt = e.target.closest("[data-text]");
    if (txt){ S.pendingAsk = txt.dataset.text; S.dialledAt = Date.now(); return; }
    const yes = e.target.closest("[data-ask-yes]");
    if (yes){ openLead(yes.dataset.askYes, { ask: true }); return; }
    const no = e.target.closest("[data-ask-no]");
    if (no){ passToUs(no.dataset.askNo); return; }
    const quick = e.target.closest("[data-quick]");
    if (quick){ openLead(quick.dataset.id, { pick: quick.dataset.quick }); return; }
    const open = e.target.closest("[data-open]");
    if (open && !e.target.closest("a")){ openLead(open.dataset.open); return; }
    const pick = e.target.closest("[data-pick]");
    if (pick){
      const k = pick.dataset.pick;
      if (askNothing(k)){ S.pick = k; renderSheet(); saveStage(); return; }
      S.pick = S.pick === k ? null : k; renderSheet();
      setTimeout(() => $("#pp-out-form, .pp-out-form")?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 30);
      return;
    }
    const cc = e.target.closest("[data-cal-connect]");
    if (cc){ calConnect(cc.dataset.calConnect); return; }
    if (e.target.closest(".pp-week") && calWeekClick(e)) return;
    const fr = e.target.closest("[data-free]");
    if (fr){ const w = $("#pp-when"); if (w){ w.value = fr.dataset.free; calRefresh(); } return; }
    const copy = e.target.closest("[data-copy]");
    if (copy){ try { await navigator.clipboard.writeText(copy.dataset.copy); toast("Number copied."); } catch(err){ toast(copy.dataset.copy); } return; }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act) return;
    if (act === "close") closeSheet();
    else if (act === "save-stage") saveStage();
    else if (act === "save-note") saveNote();
    else if (act === "ask-yes"){ S.askFor = S.openId; renderSheet(); $("#pp-move")?.scrollIntoView({ block: "start", behavior: "smooth" }); }
    else if (act === "alerts-setup"){ await checkAlerts(); openSheet("alerts"); }
    else if (act === "give") giveToClient();
    else if (act === "team-dq") teamDisqualify();
    else if (act === "welcome-ok"){ store.set("mpp_welcome", "1"); render(); }
    else if (act === "more-stages"){ S.more = !S.more; if (!S.more) S.pick = null; renderSheet(); }
    else if (act === "alerts-later"){ store.set("mpp_alerts_later", nzDay()); render(); }
    else if (act === "install-later"){ store.set("mpp_install_later", nzDay()); render(); }
    else if (act === "install-start"){
      // Android / Chrome: their own one-tap "Install app" box. Chrome only
      // offers it once the page has been open a little while, so if it isn't
      // ready yet, wait for it (the button says "Tap to install now" when it
      // is) and only show the manual steps if it never comes.
      if (S.installEvt){
        const ev = S.installEvt; S.installEvt = null; S.installWait = false;
        try { ev.prompt(); const r = await ev.userChoice; if (r?.outcome === "accepted") store.set("mpp_installed", "1"); } catch(err){}
        render();
      } else if (/Android/i.test(navigator.userAgent) && !isIOS() && !S.installWait){
        S.installWait = true; render();
        setTimeout(() => { if (S.installWait && !S.installEvt){ S.installWait = false; render(); openSheet("install"); } }, 35000);
      } else if (!S.installWait) openSheet("install");
    }
    else if (act === "alerts-on") turnOnAlerts();
    else if (act === "install"){ try { S.installEvt?.prompt(); await S.installEvt?.userChoice; } catch(err){} S.installEvt = null; renderSheet(); }
    else if (act === "save-phone") savePhone($("#pp-phone"));
    else if (act === "cal-disconnect") calDisconnect();
    else if (act === "cal-go"){ shutSheet(); S.tab = "account"; render(); window.scrollTo(0, document.body.scrollHeight); }
    else if (act === "save-phone2") savePhone($("#pp-phone2"));
    else if (act === "demo-lead") demoNewLead();
    else if (act === "demo-push"){ const id = e.target.closest("[data-id]")?.dataset.id; $("#pp-demo-push")?.remove(); if (id) openLead(id); }
    else if (DEMO && (act === "signout" || act === "change-pw")) toast("This is an example - in your own app you'd sign in with your email.");
    else if (act === "signout") signOut();
    else if (act === "change-pw") showSetPassword(true);
  });
  // Phone Pipeline: an empty stage doesn't open.
  document.addEventListener("click", (e) => { if (e.target.closest?.(".pp-plist.empty > summary")) e.preventDefault(); }, true);
  // Phone Pipeline: remember which stages are open across refreshes.
  document.addEventListener("toggle", (e) => {
    const d = e.target;
    if (!d?.dataset?.plist) return;
    if (d.open) S.plOpen.add(d.dataset.plist); else S.plOpen.delete(d.dataset.plist);
  }, true);
  document.addEventListener("input", (e) => {
    if (e.target.id === "pp-search"){
      S.q = e.target.value;
      const pos = e.target.selectionStart;
      renderLeads();
      const s = $("#pp-search"); s.focus(); try { s.setSelectionRange(pos, pos); } catch(err){}
    }
    if (e.target.id === "pp-note" && S.openId) S.drafts[S.openId] = e.target.value;
    if (e.target.id === "pp-addr" && S.openId) S.drafts["addr:" + S.openId] = e.target.value;
    if (e.target.id === "pp-scope" && S.openId) S.drafts["scope:" + S.openId] = e.target.value;
    if (e.target.id === "pp-newnote" && S.openId) S.drafts["note:" + S.openId] = e.target.value;
  });
  document.addEventListener("change", async (e) => {
    if (e.target.id === "pp-preview-client"){
      S.preview = e.target.value; store.set("mpp_preview_client", S.preview);
      S.known = null; if (S.sheet) shutSheet();
      await loadAll(true).catch(showError);
    }
    if (e.target.id === "pp-period"){ S.period = e.target.value; render(); }
    if (e.target.id === "pp-when"){ S.calWeekFor = null; calRefresh(); }
    if (e.target.id === "pp-notify"){
      const on = e.target.checked;
      try { await rpc("portal_set_settings", { p_notify: on, p_phone: null }); S.me.notify_new_leads = on; toast(on ? "We'll email you each new lead too." : "New lead emails are off."); }
      catch(err){ e.target.checked = !on; toast("Couldn't save that - try again."); }
    }
  });
  $("#pp-sheet-wrap").addEventListener("click", (e) => { if (e.target.id === "pp-sheet-wrap") closeSheet(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && S.sheet) closeSheet(); });
  // Back from the phone app: open the lead and ask how the call went.
  const back = () => {
    if (document.hidden) return;
    refreshLeads();
    if (S.pendingAsk && Date.now() - S.dialledAt > 2500){
      const id = S.pendingAsk; S.pendingAsk = null;
      if (S.openId !== id) openLead(id, { ask: true });
      else { S.askFor = id; renderSheet(); setTimeout(() => $("#pp-move")?.scrollIntoView({ block: "start", behavior: "smooth" }), 80); }
    }
  };
  document.addEventListener("visibilitychange", back);
  window.addEventListener("focus", back);
  window.addEventListener("popstate", () => { if (S.sheet) shutSheet(); });
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); S.installEvt = e; if (S.sheet === "alerts") renderSheet(); else if (S.installWait) render(); });
  window.addEventListener("appinstalled", () => { store.set("mpp_installed", "1"); S.installEvt = null; S.installWait = false; render(); });
  // A tapped phone alert while the app is open: go to that lead.
  navigator.serviceWorker?.addEventListener?.("message", (e) => { if (e.data?.lead && S.loaded) refreshAfterSave().then(() => openLead(e.data.lead, { ask: e.data.kind === "checkin" })); });
  setInterval(refreshLeads, POLL_MS);
  setInterval(tickTimers, 1000);
  // Countdown clocks move on even when nothing new arrives.
  setInterval(() => { if (S.loaded && !S.sheet && S.tab === "leads" && !document.hidden && document.activeElement?.id !== "pp-search") render(); }, 60e3);
}

/* ───────── sign in ───────── */
function showScreen(id){
  ["pp-auth", "pp-noaccess", "pp-app", "pp-linkdone"].forEach(x => { const el = $("#" + x); if (el) el.hidden = x !== id; });
}
function authMsg(id, msg){ const el = $(id); el.textContent = msg || ""; el.classList.toggle("on", !!msg); }
function showSetPassword(){
  showScreen("pp-auth");
  $("#pp-signin").hidden = true; $("#pp-setpw").hidden = false;
}
async function signOut(){
  if (sb) await sb.auth.signOut().catch(() => {});
  location.replace(location.pathname);
}
function showError(e){
  console.warn(e);
  const msg = String(e?.message || e || "");
  if (/not allowed/i.test(msg)){ showScreen("pp-noaccess"); return; }
  showScreen("pp-app");
  $("#pp-leads").innerHTML = `<div class="pp-empty">Couldn't load your leads. Check your internet, then <button type="button" class="pp-link" onclick="location.reload()">try again</button>.</div>`;
}
async function start(){
  showScreen("pp-app");
  $("#pp-leads").innerHTML = `<div class="pp-empty">Loading your leads…</div>`;
  const params = new URLSearchParams(location.search);
  const want = DEMO ? null : params.get("client");
  S.preview = want || store.get("mpp_preview_client") || null;
  if (DEMO) S.period = "90";
  S.view = store.get("mpp_view") === "board" ? "board" : "call";
  // Phones get the Pipeline as a plain list, wider screens the drag board.
  let wasNarrow = narrow();
  addEventListener("resize", () => { if (narrow() !== wasNarrow){ wasNarrow = narrow(); if (S.loaded && S.tab === "leads" && S.view === "board") renderLeads(); } });
  try {
    await loadAll(true);
  } catch(e){
    // A saved or linked client this login can't see: try again without it.
    if (S.preview){ S.preview = null; try { await loadAll(true); } catch(e2){ return showError(e2); } }
    else return showError(e);
  }
  if (S.me.viewer !== "team" && (S.me.clients || []).length < 2) S.preview = null;
  await checkAlerts(); await loadCal(); render();
  const calBack = params.get("calendar");
  if (calBack){
    history.replaceState(null, "", location.pathname);
    S.tab = "account"; render();
    toast({ connected: "Your calendar is connected.", cancelled: "Calendar not connected - you can try again any time.", expired: "That took too long - tap Connect again." }[calBack] || "Couldn't connect your calendar - try again.");
  }
  const lead = params.get("lead");
  if (lead){ history.replaceState(null, "", location.pathname); openLead(lead, { ask: S.leads.find(l => l.id === lead)?.checkin }); }
}
// "Not yet? Tap to pass them to our team" from a text or email: works without
// signing in (the link's one-off token can only hand that one lead over).
async function linkAnswer(token){
  showScreen("pp-linkdone");
  const box = $("#pp-linkdone-body");
  box.innerHTML = `<h1>Pass this lead to Mr Priceless?</h1><p class="pp-auth-sub">Our team will give them a call for you. If they get back to you first, just update them in the app.</p>
    <button type="button" class="pp-btn pp-btn-gold pp-btn-big" id="pp-link-yes">Yes, pass them over</button>
    <a class="pp-btn pp-btn-light pp-btn-big" href="./">No, open my leads</a>`;
  $("#pp-link-yes").addEventListener("click", async () => {
    try {
      const r = sb ? (await sb.rpc("portal_checkin_link", { p_token: token, p_answer: "no" })) : { data: { ok: true, first: "them" } };
      if (r.error) throw r.error;
      const first = r.data?.first || "them";
      box.innerHTML = `<h1>Done</h1><p class="pp-auth-sub">${r.data?.already ? `${esc(first)} was already sorted - nothing else to do.` : `Our team will follow ${esc(first)} up for you.`}</p><a class="pp-btn pp-btn-gold pp-btn-big" href="./">Open my leads</a>`;
    } catch(e){
      box.innerHTML = `<h1>That link didn't work</h1><p class="pp-auth-sub">It may already have been used. Open your leads to update them there.</p><a class="pp-btn pp-btn-gold pp-btn-big" href="./">Open my leads</a>`;
    }
  });
}
async function init(){
  bind();
  if (DEMO){ document.body.classList.add("pp-demo"); if (FRAMED) document.body.classList.add("pp-framed"); return start(); }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js", { scope: "./" }).then(r => { S.swReg = r; }).catch(() => {});
  const params = new URLSearchParams(location.search);
  if (params.get("checkin")){ history.replaceState(null, "", location.pathname); return linkAnswer(params.get("checkin")); }
  $("#pp-signin").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("#pp-signin-btn");
    authMsg("#pp-auth-msg", "");
    btn.disabled = true; btn.textContent = "Signing in…";
    const { error } = await sb.auth.signInWithPassword({ email: $("#pp-email").value.trim(), password: $("#pp-password").value });
    btn.disabled = false; btn.textContent = "Sign in";
    if (error) authMsg("#pp-auth-msg", /invalid/i.test(error.message) ? "That email and password don't match. Try again, or tap Forgot your password." : error.message);
  });
  $("#pp-forgot").addEventListener("click", async () => {
    const email = $("#pp-email").value.trim();
    if (!email) return authMsg("#pp-auth-msg", "Type your email above first, then tap this again.");
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    authMsg("#pp-auth-msg", error ? error.message : "Check your email for a link to choose a new password.");
  });
  $("#pp-setpw").addEventListener("submit", async (e) => {
    e.preventDefault();
    const a = $("#pp-newpw").value, b = $("#pp-newpw2").value;
    if (a.length < 8) return authMsg("#pp-setpw-msg", "Make it at least 8 characters.");
    if (a !== b) return authMsg("#pp-setpw-msg", "Those two don't match.");
    if (!sb) return showScreen("pp-app");
    const { error } = await sb.auth.updateUser({ password: a });
    if (error) return authMsg("#pp-setpw-msg", error.message);
    $("#pp-setpw").hidden = true; $("#pp-signin").hidden = false;
    toast("Password saved.");
    const { data: { session } } = await sb.auth.getSession();
    if (session) start(); else showScreen("pp-auth");
  });

  if (!sb){
    if (IS_CONFIGURED){ showScreen("pp-auth"); authMsg("#pp-auth-msg", "Couldn't load the sign-in tools. Refresh the page."); return; }
    return start();
  }
  // Opened from a "choose your password" email.
  const link = new URLSearchParams(location.hash.replace(/^#/, "") + "&" + location.search.replace(/^\?/, ""));
  const recovery = ["recovery", "invite"].includes(link.get("type"));
  const linkError = link.get("error_description");
  const { data: { session } } = await sb.auth.getSession();
  if (recovery || linkError) history.replaceState(null, "", location.pathname + (link.get("lead") ? `?lead=${encodeURIComponent(link.get("lead"))}` : ""));
  if (session && recovery) showSetPassword();
  else if (session) start();
  else {
    showScreen("pp-auth");
    if (linkError) authMsg("#pp-auth-msg", "That link has expired or was already used. Type your email and tap Forgot your password to get a new one.");
  }
  sb.auth.onAuthStateChange((event, s) => {
    if (event === "PASSWORD_RECOVERY") showSetPassword();
    else if (event === "SIGNED_IN" && s && !S.loaded && $("#pp-setpw").hidden) start();
    else if (event === "SIGNED_OUT") location.replace(location.pathname);
  });
}

/* ───────── sales demo (?demo): example jobs for their trade ─────────
   [form, what they need, size, budget, what the job's worth] */
const DEMO_TRADES = {
  concrete: { label: "Concreting", ad: ["Driveway before & after - video", "Exposed aggregate - photo"], jobs: [
    ["Driveway quote", "New driveway, about 60m²", "60m²", "$15,000 - $20,000", 16800],
    ["Patio quote", "Exposed aggregate patio out the back", "30m²", "$6,000 - $10,000", 7900],
    ["Concrete quote", "Slab for a new shed, 6m x 4m", "24m²", "$4,000 - $6,000", 5200],
    ["Concrete quote", "Paths around the house", "25m long", "$5,000 - $8,000", 6400],
    ["Driveway quote", "Old cracked driveway replaced", "45m²", "$10,000 - $15,000", 12400],
    ["Driveway quote", "Driveway and turning bay", "80m²", "$20,000+", 22800] ] },
  building: { label: "Building", ad: ["Bathroom reno walkthrough - video", "Deck build - photos"], jobs: [
    ["Renovation enquiry", "Full bathroom renovation", "2.5m x 3m bathroom", "$25,000 - $35,000", 31500],
    ["Deck quote", "New deck off the lounge", "28m²", "$15,000 - $20,000", 17200],
    ["Building enquiry", "Garage turned into a sleepout", "Single garage", "$20,000 - $30,000", 26500],
    ["Deck quote", "Replace an old rotten deck", "20m²", "$10,000 - $15,000", 12800],
    ["Renovation enquiry", "Kitchen renovation", "Galley kitchen", "$35,000 - $50,000", 44000],
    ["Building enquiry", "Small extension for a bedroom", "16m²", "$60,000+", 72000] ] },
  landscaping: { label: "Landscaping", ad: ["Backyard makeover - video", "Before & after - photos"], jobs: [
    ["Landscaping quote", "Full backyard makeover", "Whole back section", "$20,000 - $30,000", 24600],
    ["Landscaping quote", "New lawn and garden beds", "120m²", "$6,000 - $10,000", 8300],
    ["Landscaping quote", "Front yard tidy and planting", "Front section", "$3,000 - $5,000", 4200],
    ["Paving quote", "Paved patio and paths", "35m²", "$8,000 - $12,000", 10400],
    ["Landscaping quote", "Retaining wall along the boundary", "15m long", "$10,000 - $15,000", 13200],
    ["Landscaping quote", "Garden and lighting for entertaining", "Back section", "$15,000+", 18900] ] },
  painting: { label: "Painting", ad: ["Exterior repaint - before & after", "Interior refresh - photos"], jobs: [
    ["Painting quote", "Exterior repaint, 3-bed weatherboard", "3 bedrooms", "$12,000 - $18,000", 14600],
    ["Painting quote", "Roof repaint", "Iron roof, 180m²", "$5,000 - $8,000", 6700],
    ["Painting quote", "Fence and deck stain", "40m fence and a deck", "$2,000 - $4,000", 3100],
    ["Painting quote", "Rental refresh between tenants", "3 bedrooms", "$4,000 - $6,000", 5200],
    ["Painting quote", "Interior repaint, whole house", "4 bedrooms", "$8,000 - $12,000", 9800],
    ["Painting quote", "Exterior repaint, two storey", "5 bedrooms", "$20,000+", 23400] ] },
  plastering: { label: "Plastering", ad: ["Smooth walls - before & after", "GIB stopping - video"], jobs: [
    ["Plastering quote", "GIB stopping for a renovation", "4 rooms", "$6,000 - $9,000", 7400],
    ["Plastering quote", "Skim coat on old walls", "Lounge and hallway", "$3,000 - $5,000", 4300],
    ["Plastering quote", "Ceiling repair after a leak", "1 ceiling", "$1,000 - $2,000", 1600],
    ["Plastering quote", "Patch holes and new cornice", "3 rooms", "$2,000 - $3,000", 2600],
    ["Plastering quote", "Garage lined and stopped", "Double garage", "$5,000 - $7,000", 5900],
    ["Plastering quote", "Stopping for a new build", "220m² house", "$15,000+", 18500] ] },
  roofing: { label: "Roofing", ad: ["Re-roof time-lapse - video", "Leaky roof fixed - photos"], jobs: [
    ["Roofing quote", "Re-roof in Colorsteel", "190m² roof", "$25,000 - $35,000", 29800],
    ["Roofing quote", "New spouting and downpipes", "Whole house", "$4,000 - $6,000", 5100],
    ["Roofing quote", "Leak over the lounge", "One room", "$1,000 - $3,000", 1900],
    ["Roofing quote", "Skylight in the kitchen", "1 skylight", "$3,000 - $5,000", 3800],
    ["Roofing quote", "Roof restoration and paint", "160m² roof", "$8,000 - $12,000", 9700],
    ["Roofing quote", "Re-roof, two storey", "240m² roof", "$35,000+", 41200] ] },
  fencing: { label: "Fencing & decks", ad: ["New fence - before & after", "Deck build - video"], jobs: [
    ["Deck quote", "New deck off the kitchen", "25m²", "$12,000 - $18,000", 14900],
    ["Fencing quote", "Pool fence", "22m", "$5,000 - $8,000", 6200],
    ["Fencing quote", "Front fence and letterbox", "12m", "$3,000 - $5,000", 3900],
    ["Fencing quote", "Sliding driveway gate", "1 gate", "$4,000 - $6,000", 4800],
    ["Fencing quote", "Timber boundary fence", "30m long", "$6,000 - $9,000", 7600],
    ["Deck quote", "Deck and pergola", "35m²", "$20,000+", 23700] ] },
};
const DEMO_PLACES = {
  nz: { suburbs: ["Albany", "Takapuna", "Howick", "Glenfield", "Te Atatū", "Northcote", "Birkenhead", "Remuera", "Pakuranga", "Henderson", "Ōrewa", "Mt Albert", "Botany", "Massey"],
    streets: ["Kauri Road", "Rata Street", "Tōtara Avenue", "Rimu Crescent", "Kōwhai Drive"], phone: (i) => `021 555 01${10 + i}`, mail: "example.co.nz",
    names: ["Hemi Walker", "Sarah Lin", "Tom Fraser", "Aroha Pene", "Mike Doyle", "Kate Moore", "Raj Patel", "Lisa Brown", "Grant Ellis", "Ben Carter", "Jade Kerr", "Pita Rangi", "Mere Tane", "Olivia Chen", "Sam Taylor", "Chris Wong", "Emma Scott", "Josh Reid", "Anna Singh", "Dave Murphy", "Ngaio Hura", "Matt Kelly", "Priya Nair", "Luke Hansen"] },
  au: { suburbs: ["Castle Hill", "Penrith", "Parramatta", "Cronulla", "Ryde", "Hornsby", "Liverpool", "Manly", "Chatswood", "Bankstown", "Blacktown", "Epping", "Camden", "Kellyville"],
    streets: ["Wattle Street", "Banksia Avenue", "Grevillea Road", "Waratah Crescent", "Jacaranda Drive"], phone: (i) => `0491 570 1${10 + i}`, mail: "example.com.au",
    names: ["Jack Wilson", "Sarah Lin", "Tom Fraser", "Chloe Nguyen", "Mike Doyle", "Kate Moore", "Raj Patel", "Lisa Brown", "Grant Ellis", "Ben Carter", "Jade Kerr", "Liam O'Brien", "Mia Russo", "Olivia Chen", "Sam Taylor", "Chris Wong", "Emma Scott", "Josh Reid", "Anna Singh", "Dave Murphy", "Zoe Mitchell", "Matt Kelly", "Priya Nair", "Luke Hansen"] },
};
const demoPack = () => DEMO_TRADES[QS.get("trade")] || DEMO_TRADES.building;
const demoPlace = () => DEMO_PLACES[QS.get("place")] || DEMO_PLACES.nz;
let demoSeq = 0;
function demoLead(i, j, o){
  const P = demoPlace(), name = P.names[i % P.names.length], first = name.split(" ")[0].toLowerCase().replace(/[^a-z]/g, "");
  return { email: `${first}@${P.mail}`, log: [], notes: [], client_calls: true, ours: false, status: "new", stage: "new",
    id: "d" + i, name, phone: P.phone(i), city: P.suburbs[i % P.suburbs.length], form: j[0], ad: demoPack().ad[i % 2], google: i % 6 === 4,
    answers: [{ q: "What do you need done?", a: j[1] }, { q: "How big is the job?", a: j[2] }, { q: "What are you looking to invest?", a: o.budget || j[3] },
      { q: "When are you hoping to get it done?", a: o.timing || "In the next month" }, { q: "Do you own the property?", a: o.own || "Yes" }], ...o.extra };
}
function salesDemo(){
  const P = demoPack(), PL = demoPlace(), J = P.jobs;
  const iso = (ms) => new Date(ms).toISOString(), now = Date.now(), min = 60e3, hr = 3600e3, dy = 86400e3;
  const at = (ms) => iso(now - ms), ahead = (ms) => iso(now + ms);
  const tomorrowAt = (h, plus = 1) => { const d = new Date(); d.setDate(d.getDate() + plus); d.setHours(h, 0, 0, 0); return d.toISOString(); };
  const addr = (i) => `${12 + i * 7} ${PL.streets[i % PL.streets.length]}, ${PL.suburbs[i % PL.suburbs.length]}`;
  const na = (o, n, due) => ({ status: "no_answer", stage: n >= 3 ? "nurture" : "no_answer", na_count: n, first_na_at: at(o + 5 * min), last_na_at: at(o + 4 * min), call_due_at: due,
    log: Array.from({ length: n }, (_, k) => ({ at: at(o - k * dy * 0.4), by: "you", outcome: "no_answer" })), notes: [{ at: at(o), stage: "no_answer", from: "new" }] });
  const rang = (ago, after = 4) => ({ dialled_at: at(ago - after * min), seen_at: at(ago - min) });
  const leads = [
    demoLead(0, J[0], { timing: "ASAP", extra: { at: at(4 * min) } }),
    demoLead(1, J[1], { timing: "In the next month", extra: { at: at(38 * min) } }),
    demoLead(2, J[2], { timing: "Just getting prices for now", own: "Renting", extra: { at: at(2.5 * hr), seen_at: at(2 * hr) } }),
    demoLead(3, J[3], { timing: "In the next few weeks", extra: { at: at(27 * hr), ...rang(27 * hr), ...na(25 * hr, 1, at(hr)) } }),
    demoLead(4, J[4], { timing: "Within a month", extra: { at: at(5 * hr), ...rang(5 * hr, 3), status: "call_back", stage: "call_scheduled", next_at: ahead(45 * min),
      notes: [{ at: at(4.8 * hr), stage: "call_scheduled", from: "new", when: ahead(45 * min), note: "At work - ring after lunch" }] } }),
    demoLead(5, J[5], { timing: "ASAP", extra: { at: at(7 * hr), ...rang(7 * hr, 2), ...na(6 * hr, 1, ahead(18 * hr)) } }),
    demoLead(6, J[0], { timing: "Before Christmas", extra: { at: at(26 * hr), ...rang(26 * hr, 5), status: "booked", stage: "site_visit", next_at: tomorrowAt(10), address: addr(6),
      notes: [{ at: at(25.5 * hr), stage: "site_visit", from: "new", when: tomorrowAt(10), note: "Keen to get it done before Christmas" }] } }),
    demoLead(7, J[1], { extra: { at: at(2 * dy), ...rang(2 * dy, 6), status: "booked", stage: "site_visit", next_at: tomorrowAt(14, 3), address: addr(7),
      notes: [{ at: at(2 * dy - hr), stage: "site_visit", from: "new", when: tomorrowAt(14, 3) }] } }),
    demoLead(8, J[4], { extra: { at: at(5 * dy), ...rang(5 * dy, 3), status: "booked", stage: "quote_to_send", stage_at: at(dy), address: addr(8),
      notes: [{ at: at(4 * dy), stage: "site_visit", from: "new" }, { at: at(dy), stage: "quote_to_send", from: "site_visit", note: "Measured up - quote by Friday" }] } }),
    demoLead(9, J[5], { extra: { at: at(6 * dy), ...rang(6 * dy, 7), status: "booked", stage: "quote_sent", quote_amount: J[5][4], quote_sent_at: at(2 * dy), stage_at: at(2 * dy),
      notes: [{ at: at(5 * dy), stage: "site_visit", from: "new" }, { at: at(2 * dy), stage: "quote_sent", from: "site_visit", amount: J[5][4] }] } }),
    demoLead(10, J[3], { extra: { at: at(10 * dy), ...rang(10 * dy, 4), status: "booked", stage: "quote_sent", quote_amount: J[3][4], quote_sent_at: at(5 * dy), stage_at: at(5 * dy),
      notes: [{ at: at(8 * dy), stage: "site_visit", from: "new" }, { at: at(5 * dy), stage: "quote_sent", from: "site_visit", amount: J[3][4] }] } }),
    demoLead(11, J[0], { extra: { at: at(9 * dy), ...rang(9 * dy, 2), status: "booked", stage: "won", job_value: J[0][4], stage_at: at(dy),
      notes: [{ at: at(8 * dy), stage: "site_visit" }, { at: at(5 * dy), stage: "quote_sent", amount: J[0][4] }, { at: at(dy), stage: "won", amount: J[0][4], note: "Starting in two weeks" }] } }),
    demoLead(12, J[4], { extra: { at: at(16 * dy), ...rang(16 * dy, 5), status: "booked", stage: "won", job_value: J[4][4], stage_at: at(8 * dy),
      notes: [{ at: at(15 * dy), stage: "site_visit" }, { at: at(12 * dy), stage: "quote_sent", amount: J[4][4] }, { at: at(8 * dy), stage: "won", amount: J[4][4] }] } }),
    demoLead(13, J[1], { extra: { at: at(30 * dy), ...rang(30 * dy, 3), status: "booked", stage: "won", job_value: J[1][4], stage_at: at(19 * dy),
      notes: [{ at: at(28 * dy), stage: "site_visit" }, { at: at(24 * dy), stage: "quote_sent", amount: J[1][4] }, { at: at(19 * dy), stage: "won", amount: J[1][4] }] } }),
    demoLead(14, J[2], { extra: { at: at(12 * dy), ...rang(12 * dy, 6), status: "not_interested", stage: "lost", lost_reason: "Went with someone else",
      notes: [{ at: at(11 * dy), stage: "site_visit", from: "new" }, { at: at(7 * dy), stage: "lost", from: "site_visit", reason: "Went with someone else" }] } }),
    demoLead(15, J[3], { extra: { at: at(14 * dy), ...rang(14 * dy, 4), ...na(13 * dy, 3, null) } }),
    demoLead(16, J[5], { timing: "Not sure yet", extra: { at: at(8 * dy), ...rang(8 * dy, 3), status: "not_interested", stage: "not_qualified", lost_reason: "Out of our area",
      notes: [{ at: at(8 * dy - hr), stage: "not_qualified", from: "new", reason: "Out of our area" }] } }),
    demoLead(17, J[5], { extra: { at: at(45 * dy), ...rang(45 * dy, 5), status: "booked", stage: "won", job_value: J[5][4], stage_at: at(32 * dy),
      notes: [{ at: at(43 * dy), stage: "site_visit" }, { at: at(38 * dy), stage: "quote_sent", amount: J[5][4] }, { at: at(32 * dy), stage: "won", amount: J[5][4] }] } }),
  ];
  demoSeq = leads.length;
  const avg = Math.round(J.reduce((s, j) => s + j[4], 0) / J.length / 100) * 100, trade = P.label.toLowerCase();
  const r = (n, ago, o) => ({ id: "r" + n, number: n, from: iso(now - (ago + 13) * dy).slice(0, 10), to: iso(now - ago * dy).slice(0, 10), made_at: at((ago - 1) * dy), ...o });
  const rev1 = avg, rev2 = avg * 2, rev3 = avg * 3;
  return {
    me: { viewer: "client", email: `you@yourbusiness.${PL.mail.split(".").slice(1).join(".")}`, name: "you", notify_new_leads: true, phone: null, push_key: null, clients: [] },
    client: { id: "demo", name: (QS.get("name") || "").trim().slice(0, 60) || "Your Business", stage: "quote_guarantee", quote_target: 10, quotes_sent: 7,
      since: at(75 * dy), ads_since: at(60 * dy).slice(0, 10), monthly_ad_spend: 1500, client_calls: true, report_anchor: null, last_report_at: at(6 * dy),
      services: "Facebook and Instagram ads that bring you leads, this app to call them from, and a report every two weeks.",
      manager: null, manager_name: (QS.get("am") || "").trim().slice(0, 40) || "The Mr Priceless team", manager_email: null },
    leads,
    reports: {
      lifetime: { ad_spend: 2670, ad_leads: 53, leads: 58, quotes: 16, jobs: 6, job_value: rev1 + rev2 + rev3 },
      reports: [
        r(3, 1, { enquiries: 18, quotes_booked: 7, quoted: 6, jobs: 3, revenue: rev3, ad_spend: 980, revenue_to_date: rev1 + rev2 + rev3, invested_to_date: 8470, profit_to_date: Math.round((rev1 + rev2 + rev3) * 0.3),
          summary: `Your best fortnight yet - 18 leads and three ${trade} jobs won. The "${P.ad[0]}" ad is doing most of the work.`, did: `Launched the ${P.ad[0].split(" - ")[0].toLowerCase()} ad\nMoved budget onto the ad bringing the best leads\nTuned the form so you only get real jobs`, next: ["Film a customer story on your next job", "Test a summer offer", "Push your biggest jobs harder"] }),
        r(2, 15, { enquiries: 21, quotes_booked: 6, quoted: 5, jobs: 2, revenue: rev2, ad_spend: 1050, revenue_to_date: rev1 + rev2, invested_to_date: 5640, profit_to_date: Math.round((rev1 + rev2) * 0.3),
          summary: "Steady fortnight. Quotes are turning into jobs well.", did: "Refreshed the photos on two ads\nAdded a budget question to the form", next: ["New video ad"] }),
        r(1, 29, { enquiries: 14, quotes_booked: 4, quoted: 3, jobs: 1, revenue: rev1, ad_spend: 640, revenue_to_date: rev1, invested_to_date: 2640, profit_to_date: Math.round(rev1 * 0.3),
          summary: "Ads went live and the first leads came straight in.", did: "Built and launched three ads", next: ["Watch which ad brings the best leads"] }),
      ],
    },
    ads: [],
  };
}
// "See a new lead come in": a fresh lead drops in at the top of Call now, the
// chime plays, and a text slides down like the one they'd get on their phone.
function demoNewLead(){
  if (!S.loaded) return;
  const d = demoData(), J = demoPack().jobs, i = demoSeq++;
  const l = demoLead(i, J[i % J.length], { timing: "ASAP", extra: { id: "dn" + i, at: new Date().toISOString() } });
  d.leads.unshift(l);
  S.leads = JSON.parse(JSON.stringify(d.leads));
  S.known?.add(l.id);
  if (S.sheet) shutSheet();
  S.tab = "leads"; S.view = "call"; S.q = "";
  render(); window.scrollTo({ top: 0, behavior: "smooth" });
  chime();
  $("#pp-demo-push")?.remove();
  const el = document.createElement("button");
  el.type = "button"; el.id = "pp-demo-push"; el.className = "pp-demo-push"; el.dataset.act = "demo-push"; el.dataset.id = l.id;
  el.innerHTML = `<span class="pp-dp-top"><i aria-hidden="true">💬</i>Messages<em>now</em></span><b>Mr Priceless</b><span>New lead - ${esc(l.name)}. Call them now in the My Leads app.</span>`;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add("out"), 6500);
  setTimeout(() => el.remove(), 7200);
}
function demoBarHtml(){
  if (FRAMED) return "";
  return `<div class="pp-demobar"><div><b>Example app</b><small>This is what your app looks like. Tap around - nothing here is real.</small></div>
    <button type="button" class="pp-btn pp-btn-gold" data-act="demo-lead">See a new lead come in</button></div>`;
}

/* ───────── demo data (no Supabase config: testing only) ───────── */
let demo = null;
function demoData(){
  if (demo) return demo;
  if (DEMO) return (demo = salesDemo());
  const ago = (m) => new Date(Date.now() - m * 60e3).toISOString();
  const ahead = (m) => new Date(Date.now() + m * 60e3).toISOString();
  const dayAgo = (d) => new Date(Date.now() - d * 86400e3).toISOString().slice(0, 10);
  const access = store.get("mpp_demo_viewer") || "client";
  const L = (o) => ({ email: "", answers: [], log: [], notes: [], client_calls: true, ours: false, status: "new", stage: "new", ...o });
  demo = {
    me: { viewer: access, email: access === "team" ? "team@example.com" : "client@example.com", name: "Brett", notify_new_leads: true, phone: null, push_key: null,
      clients: access === "team" ? [{ id: "c1", name: "BB Build Ltd" }, { id: "c2", name: "A and B Concrete" }] : [{ id: "c1", name: "BB Build Ltd" }] },
    client: { id: "c1", name: "BB Build Ltd", stage: "quote_guarantee", quote_target: 10, quotes_sent: 4, since: ago(60 * 24 * 75), ads_since: ago(60 * 24 * 60).slice(0, 10),
      monthly_ad_spend: 1500, services: "Facebook and Instagram ads, lead follow-up and fortnightly reports.", client_calls: true, manager: "max", manager_name: "Max Smith", manager_email: "accounts@example.com", report_anchor: null, last_report_at: ago(60 * 24 * 6) },
    leads: [
      L({ id: "l1", name: "Hemi Walker", phone: "021 555 0148", email: "hemi.w@example.co.nz", at: ago(3), form: "Driveway quote", city: "Albany, Auckland", address: "12 Kauri Road, Albany",
        answers: [{ q: "What do you need done?", a: "Whole driveway replaced, about 60m2" }, { q: "what_are_you_looking_to_invest", a: "$15,000 - $20,000" }, { q: "when_are_you_hoping_to_get_it_done", a: "asap" }, { q: "Do you own the property?", a: "Yes" }],
        ad: "Driveway before/after - video" }),
      L({ id: "l2", name: "Sarah Lin", phone: "027 555 0172", at: ago(42), form: "Patio", city: "Hamilton East", seen_at: ago(30),
        answers: [{ q: "when_are_you_hoping_to_complete_the_project", a: "3-6_months" }, { q: "Budget", a: "Not sure" }, { q: "What are you looking to get done?", a: "Patio out the back" }] }),
      L({ id: "l3", name: "Tom Fraser", phone: "022 555 0190", email: "tom@example.com", at: ago(60 * 30), form: "Retaining wall", city: "Te Atatū", status: "no_answer", stage: "no_answer",
        answers: [{ q: "What's the job?", a: "Retaining wall, 12m long" }, { q: "Budget", a: "$8k" }], first_na_at: ago(60 * 50), last_na_at: ago(60 * 26), na_count: 2, call_due_at: ahead(60 * 24 * 6),
        log: [{ at: ago(60 * 50), by: "you", outcome: "no_answer" }, { at: ago(60 * 26), by: "you", outcome: "no_answer", note: "Left a voicemail" }], notes: [{ at: ago(60 * 26), stage: "no_answer", from: "new", note: "Left a voicemail" }] }),
      L({ id: "l13", name: "Pita Rangi", phone: "021 555 0177", at: ago(60 * 27), form: "Driveway quote", city: "Northcote", status: "no_answer", stage: "no_answer", first_na_at: ago(60 * 25), last_na_at: ago(60 * 25), na_count: 1, call_due_at: ago(60),
        answers: [{ q: "When", a: "Next few weeks" }, { q: "Budget", a: "$10k" }], log: [{ at: ago(60 * 25), by: "you", outcome: "no_answer" }], notes: [{ at: ago(60 * 25), stage: "no_answer", from: "new" }] }),
      L({ id: "l12", name: "Mere Tane", phone: "021 555 0133", at: ago(60 * 24 * 9), form: "Driveway quote", city: "Glenfield", status: "no_answer", stage: "nurture",
        first_na_at: ago(60 * 24 * 9), last_na_at: ago(60 * 25), na_count: 3,
        answers: [{ q: "When", a: "This month" }, { q: "Budget", a: "$12k" }], log: [{ at: ago(60 * 24 * 9), by: "you", outcome: "no_answer" }, { at: ago(60 * 24 * 8), by: "you", outcome: "no_answer" }, { at: ago(60 * 25), by: "you", outcome: "no_answer" }] }),
      L({ id: "l4", name: "Aroha Pene", phone: "021 555 0111", at: ago(60 * 50), form: "Driveway quote", city: "Howick", status: "no_answer", stage: "no_answer", ours: true, handed_over_at: ago(60 * 2), handover_reason: "client_no",
        answers: [{ q: "When", a: "Next month" }], log: [{ at: ago(60 * 47), by: "you", outcome: "no_answer" }, { at: ago(60), by: "Mr Priceless", outcome: "no_answer", note: "" }] }),
      L({ id: "l11", name: "Jade Kerr", phone: "021 555 0122", at: ago(60 * 7), form: "Driveway quote", city: "Birkenhead", status: "no_answer", stage: "no_answer", first_na_at: ago(60 * 6), last_na_at: ago(60 * 6), na_count: 1, call_due_at: ahead(60 * 18),
        answers: [{ q: "When", a: "ASAP" }, { q: "Budget", a: "$15k" }], log: [{ at: ago(60 * 6), by: "you", outcome: "no_answer" }], notes: [{ at: ago(60 * 6), stage: "no_answer", from: "new" }] }),
      L({ id: "l5", name: "Mike Doyle", phone: "021 555 0133", at: ago(60 * 50), form: "Driveway quote", city: "Albany", address: "4 Rata St, Albany", status: "site_visit", stage: "site_visit", next_at: ahead(60 * 20),
        answers: [{ q: "Budget", a: "$12k" }, { q: "Size", a: "40m2" }], notes: [{ at: ago(60 * 49), stage: "site_visit", from: "new", when: ahead(60 * 20), note: "Wants exposed aggregate" }] }),
      L({ id: "l6", name: "Kate Moore", phone: "021 555 0144", at: ago(60 * 24 * 6), form: "Driveway quote", city: "Glenfield", status: "booked", stage: "quote_to_send", stage_at: ago(60 * 24 * 2),
        answers: [{ q: "Budget", a: "$20k+" }], notes: [{ at: ago(60 * 24 * 5), stage: "site_visit", from: "new" }, { at: ago(60 * 24 * 2), stage: "quote_to_send", from: "site_visit" }] }),
      L({ id: "l7", name: "Raj Patel", phone: "021 555 0155", at: ago(60 * 24 * 9), form: "Patio", city: "Takapuna", status: "booked", stage: "quote_sent", quote_amount: 9400, quote_sent_at: ago(60 * 24 * 4), stage_at: ago(60 * 24 * 4),
        answers: [{ q: "Budget", a: "$10k" }], notes: [{ at: ago(60 * 24 * 7), stage: "site_visit", from: "new" }, { at: ago(60 * 24 * 4), stage: "quote_sent", from: "site_visit", amount: 9400 }] }),
      L({ id: "l8", name: "Lisa Brown", phone: "021 555 0166", at: ago(60 * 24 * 12), form: "Driveway quote", city: "Albany", status: "booked", stage: "won", job_value: 14200, stage_at: ago(60 * 24 * 1),
        notes: [{ at: ago(60 * 24 * 10), stage: "site_visit" }, { at: ago(60 * 24 * 7), stage: "quote_sent", amount: 14200 }, { at: ago(60 * 24), stage: "won", amount: 14200 }] }),
      L({ id: "l9", name: "Grant Ellis", phone: "027 555 0164", at: ago(60 * 24 * 6), form: "Patio", city: "Mt Maunganui", status: "not_interested", stage: "lost", lost_reason: "Went with someone else",
        notes: [{ at: ago(60 * 24 * 5), stage: "lost", from: "new", reason: "Went with someone else" }] }),
      L({ id: "l10", name: "Ben Carter", phone: "021 555 0109", at: ago(60 * 5), form: "Driveway quote", city: "Takapuna", status: "call_back", stage: "call_scheduled", next_at: ahead(45),
        answers: [{ q: "When", a: "Within a month" }], notes: [{ at: ago(60 * 4), stage: "call_scheduled", from: "new", when: ahead(45), note: "At work, ring after lunch" }] }),
    ],
    reports: {
      lifetime: { ad_spend: 1472.5, ad_leads: 47, leads: 52, quotes: 14, jobs: 5, job_value: 61800 },
      reports: [
        { id: "r3", from: dayAgo(14), to: dayAgo(1), made_at: ago(60 * 24), number: 3, enquiries: 18, quotes_booked: 6, quoted: 5, jobs: 2, revenue: 26400, ad_spend: 980, revenue_to_date: 61800, invested_to_date: 7472.5, profit_to_date: 18540,
          summary: "Your best fortnight yet - 18 leads and two driveways signed. The new before/after video is doing most of the work.", did: "Launched the before/after driveway video\nMoved budget off the patio ad\nCalled every lead within 5 minutes", next: ["Film a second customer story", "Test a winter offer", "Push exposed aggregate"] },
        { id: "r2", from: dayAgo(28), to: dayAgo(15), made_at: ago(60 * 24 * 15), number: 2, enquiries: 21, quotes_booked: 5, quoted: 6, jobs: 2, revenue: 21200, ad_spend: 1880, revenue_to_date: 35400, invested_to_date: 5980, profit_to_date: 10620,
          summary: "Steady fortnight. Quotes are turning into jobs well.", did: "Refreshed the photos on two ads\nAdded a budget question to the form", next: ["New video ad"] },
        { id: "r1", from: dayAgo(42), to: dayAgo(29), made_at: ago(60 * 24 * 29), number: 1, enquiries: 13, quotes_booked: 4, quoted: 3, jobs: 1, revenue: 14200, ad_spend: 640, revenue_to_date: 14200, invested_to_date: 2640, profit_to_date: 4260,
          summary: "Ads went live and the first leads came straight in.", did: "Built and launched three ads", next: ["Watch which ad brings the best leads"] },
      ],
    },
    ads: [
      { id: "a1", name: "Driveway before/after - video", campaign: "Driveways - Auckland", status: "active", media: "video", spend: 842.5, results: 31, cost_per_result: 27.18, updated_at: ago(300) },
      { id: "a2", name: "Exposed aggregate - static", campaign: "Driveways - Auckland", status: "learning", spend: 410, results: 12, cost_per_result: 34.17, updated_at: ago(300) },
      { id: "a3", name: "Patio offer - static", campaign: "Patios", status: "paused", spend: 220, results: 4, cost_per_result: 55, updated_at: ago(300) },
    ],
  };
  return demo;
}
async function demoRpc(fn, args){
  const d = demoData();
  const copy = (x) => JSON.parse(JSON.stringify(x));
  if (fn === "portal_me") return copy({ ...d.me, client: d.client });
  if (fn === "portal_leads") return copy(d.leads);
  if (fn === "portal_reports") return copy(d.reports);
  if (fn === "portal_set_settings"){ if (args.p_notify != null) d.me.notify_new_leads = !!args.p_notify; if (args.p_phone != null) d.me.phone = args.p_phone || null; return { ok: true }; }
  if (fn === "portal_save_push") return { ok: true };
  if (fn === "portal_team_sort"){
    const now = new Date().toISOString();
    d.leads.filter(x => (args.p_leads || []).includes(x.id)).forEach(x => {
      Object.assign(x, { stage: "not_qualified", stage_at: now, lost_reason: "Disqualified by Mr Priceless", call_due_at: null });
      x.notes.push({ at: now, stage: "not_qualified", by: "Mr Priceless", note: "Disqualified by Mr Priceless" });
    });
    return { ok: true };
  }
  const l = d.leads.find(x => x.id === args.p_lead);
  if (!l) throw new Error("Not allowed");
  if (fn === "portal_checkin" && l.checkin && l.checkin_final === false){ l.checkin = false; l.notes.push({ at: new Date().toISOString(), note: "Not heard back yet - one last try" }); return { ok: true, again_at: l.call_due_at }; }
  if (fn === "portal_checkin"){ l.ours = true; l.checkin = false; l.handed_over_at = new Date().toISOString(); l.handover_reason = "client_no"; l.notes.push({ at: new Date().toISOString(), note: "Passed to Mr Priceless to follow up" }); return { ok: true }; }
  if (fn === "portal_log_call"){
    if (args.p_outcome === "seen") l.seen_at = l.seen_at || new Date().toISOString();
    if (args.p_outcome === "dialled") l.dialled_at = new Date().toISOString();
    return { ok: true };
  }
  if (fn === "portal_give_to_client"){
    const now = new Date().toISOString();
    Object.assign(l, { ours: false, client_calls: true, stage: "new", stage_at: now, assigned_at: now, handed_over_at: null, handover_reason: null, checkin: false, checkin_deadline: null, first_na_at: null, dialled_at: null, seen_at: null, na_count: 0, last_na_at: null, call_due_at: null });
    l.notes.push({ at: now, stage: "new", by: "Mr Priceless", note: "Passed to you to call" });
    return { ok: true };
  }
  if (fn === "portal_update_lead"){
    const now = new Date().toISOString(), st = args.p_stage;
    if (st === "call_scheduled" && !args.p_when) throw new Error("Pick when to follow up");
    if (st === "site_visit" && !args.p_when) throw new Error("Pick when the visit is");
    if (st === "site_visit" && !String(args.p_address || l.address || "").trim()) throw new Error("Add the job's address");
    if (args.p_address) l.address = args.p_address;
    if (args.p_scope) l.scope = args.p_scope;
    l.notes.push(Object.fromEntries(Object.entries({ at: now, stage: st, from: st ? l.stage : null, note: args.p_note, when: args.p_when, amount: args.p_amount, reason: args.p_reason, by: d.me?.viewer === "team" ? "Mr Priceless" : null }).filter(([, v]) => v != null && v !== "")));
    if (st){
      const finalAsk = l.checkin && l.checkin_final !== false;
      if (l.checkin){ l.checkin = false; if (st === "no_answer" && finalAsk){ l.ours = true; l.handed_over_at = now; l.handover_reason = "client_no"; } }
      if (st === "no_answer"){
        l.log.push({ at: now, by: "you", outcome: "no_answer", note: args.p_note || "" }); l.first_na_at = l.first_na_at || now;
        l.na_count = (l.na_count || 0) + 1; l.last_na_at = now;
        l.call_due_at = l.na_count === 1 ? new Date(Date.now() + 864e5).toISOString() : l.na_count === 2 ? new Date(Date.now() + 7 * 864e5).toISOString() : null;
      } else l.call_due_at = null;
      if (st === "no_answer" && l.na_count >= 3){ l.stage = "nurture"; l.stage_at = now; l.notes[l.notes.length - 1].stage = "nurture"; return { ok: true }; }
      l.stage = st; l.stage_at = now;
      if (st === "call_scheduled" || st === "site_visit") l.next_at = args.p_when; else l.next_at = null;
      if (st === "quote_sent"){ if (args.p_amount != null) l.quote_amount = args.p_amount; l.quote_sent_at = now; }
      if (st === "won") l.job_value = args.p_amount ?? l.quote_amount ?? null;
      if (st === "lost" || st === "not_qualified") l.lost_reason = args.p_reason;
    }
    return { ok: true };
  }
  throw new Error("Unknown");
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
