// Pre-call nurture (8 Dec 2026): the texts and emails a prospect gets between booking a sales
// call and the call itself, sent by the CRM (texts through TNZ, emails through our email
// sender) instead of GHL's workflow. Every message is a row in precall_nurture_steps, edited
// on Sales → Meetings → Messages. Pure functions only, so they're tested (nurture_test.ts).
// js/app.js has the same rules (pmNurtureDue / pmNurtureRender) for the page's preview and the
// timeline's "coming up" list - keep them in step.

export type Step = {
  key: string;
  channel: "sms" | "email";
  name?: string;
  timing: "booked" | "after_booking_day" | "before_meeting_day" | "before_meeting_min" | "noshow" | "onehour_noanswer";
  days?: number;        // after_booking_day / before_meeting_day
  at_time?: string;     // "HH:MM" NZ, for the day timings
  minutes?: number;     // booked / before_meeting_min / noshow / onehour_noanswer
  min_before?: number;  // the send must be at least this many minutes before the meeting
  only_if?: "any" | "confirmed" | "unconfirmed";
  subject?: string | null;
  body: string;
  enabled?: boolean;
};

const TZ = "Pacific/Auckland";
type P = { y: number; m: number; d: number; h: number; mi: number; wd: string };
export function nzParts(d: Date): P {
  const o: Record<string, string> = {};
  new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, hourCycle: "h23", weekday: "long", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(d).forEach((p) => { o[p.type] = p.value; });
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, wd: o.weekday };
}
export const nzDay = (t: number) => { const p = nzParts(new Date(t)); return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`; };
export const addDays = (day: string, n: number) => { const t = new Date(day + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
// "2026-12-10" + "14:00" in NZ -> that moment (ms).
export function nzAt(day: string, time: string) {
  const [y, m, d] = day.split("-").map(Number), [h, mi] = (time || "09:00").split(":").map(Number);
  const want = Date.UTC(y, m - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 2; i++) { const p = nzParts(new Date(t)); t += want - Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi); }
  return t;
}

export const PRE_MEETING = ["booked", "after_booking_day", "before_meeting_day", "before_meeting_min"];

// When this step goes to this meeting (ms), or null when it doesn't go at all.
// Booked-from is when it was booked or last moved (a reschedule starts the messages again).
export function dueAt(s: Step, m: any): number | null {
  const M = Date.parse(m.starts_at), from = Date.parse(m.tasks_from || m.booked_at || m.created_at);
  if (!M || !from) return null;
  let d: number | null = null;
  switch (s.timing) {
    case "booked": d = from + (s.minutes || 0) * 60e3; break;
    case "after_booking_day": d = nzAt(addDays(nzDay(from), s.days || 0), s.at_time || "09:00"); break;
    case "before_meeting_day": d = nzAt(addDays(nzDay(M), -(s.days || 0)), s.at_time || "09:00"); break;
    case "before_meeting_min": d = M - (s.minutes || 0) * 60e3; break;
    case "noshow": d = m.outcome === "noshow" && m.outcome_at ? Date.parse(m.outcome_at) + (s.minutes || 0) * 60e3 : null; break;
    case "onehour_noanswer": d = m.onehour_noanswer_at ? Date.parse(m.onehour_noanswer_at) + (s.minutes || 0) * 60e3 : null; break;
  }
  if (d == null || isNaN(d)) return null;
  if (PRE_MEETING.includes(s.timing)) {
    if (d < from - 60e3) return null;                                          // before they'd booked
    if ((s.timing === "after_booking_day" || s.timing === "before_meeting_day") && d - from < 2 * 3600e3) return null; // too soon after booking
    if (M - d < Math.max(1, s.min_before ?? 30) * 60e3) return null;          // too close to the meeting
  }
  if (s.timing === "onehour_noanswer" && d >= M) return null;
  return d;
}

// Is it this step's moment right now, for this meeting? (why not, if not)
export function shouldSend(s: Step, m: any, now: number): { ok: boolean; why?: string; due?: number } {
  const due = dueAt(s, m);
  if (due == null) return { ok: false, why: "not_for_this_meeting" };
  if (now < due) return { ok: false, why: "not_yet", due };
  if (now - due > 90 * 60e3) return { ok: false, why: "missed", due };
  if (s.timing === "noshow") { if (m.outcome !== "noshow") return { ok: false, why: "showed" }; }
  else if (m.status !== "scheduled" || m.outcome) return { ok: false, why: "meeting_over" };
  if (s.only_if === "confirmed" && m.confirmation_status !== "confirmed") return { ok: false, why: "not_confirmed" };
  if (s.only_if === "unconfirmed" && m.confirmation_status === "confirmed") return { ok: false, why: "confirmed" };
  if (s.channel === "sms") { const h = nzParts(new Date(now)).h; if (h < 7 || h >= 21) return { ok: false, why: "quiet_hours", due }; }
  return { ok: true, due };
}

// [Something to fill in] left in a message (a [Label](link) button is fine).
export const hasBlanks = (text: string) => /\[[^\]\n]+\](?!\()/.test(text || "");

const NAME: Record<string, string> = { max: "Maximus", rocky: "Rocky", gabriel: "Gabriel", raheem: "Randy", thor: "Thor" };
export const closerFirst = (key: string) => NAME[key] || (key ? key.charAt(0).toUpperCase() + key.slice(1) : "the team");
const clock = (t: number) => { const p = nzParts(new Date(t)); return `${p.h % 12 || 12}:${String(p.mi).padStart(2, "0")}${p.h < 12 ? "am" : "pm"}`; };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// Fills {first_name}, {business}, {closer}, {day}, {date}, {time}, {meet_link}. {day} is
// "today" / "tomorrow" / "on Thursday", counted from when the message goes.
export function render(text: string, m: any, sendAt: number): string {
  const M = Date.parse(m.starts_at), p = nzParts(new Date(M));
  const gap = (Date.parse(nzDay(M)) - Date.parse(nzDay(sendAt))) / 86400e3;
  const vars: Record<string, string> = {
    first_name: String(m.first_name || "").trim().split(/\s+/)[0] || "there",
    business: String(m.business_name || "").trim() || "your business",
    closer: closerFirst(m.closer),
    day: gap === 0 ? "today" : gap === 1 ? "tomorrow" : `on ${p.wd}`,
    date: `${p.wd} ${p.d} ${MONTHS[p.m - 1]}`,
    time: clock(M),
    meet_link: m.meet_link || "the link in your calendar invite",
  };
  return String(text || "").replace(/\{(\w+)\}/g, (all, k) => (k in vars ? vars[k] : all));
}

export const OPT_OUT = " Reply STOP to opt out.";
