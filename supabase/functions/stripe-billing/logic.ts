// Pure pieces of the monthly Stripe invoicing (no network), tested by logic_test.ts.

export const GST_RATE = 0.15;
export const SITE = "https://rocky-toky.github.io/mr-priceless-crm/";

// Today's date in New Zealand (YYYY-MM-DD) and the NZ hour.
export function nzDay(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
export function nzHour(d = new Date()) {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Pacific/Auckland", hour: "2-digit", hour12: false }).format(d)) % 24;
}
export function addDays(day: string, n: number) {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// A month on, same day of the month (the 31st becomes the month's last day).
// `dom` is the day they're billed on, so Jan 31 -> Feb 28 -> Mar 31.
export function addMonth(day: string, dom?: number) {
  const [y, m] = day.split("-").map(Number);
  const want = dom || Number(day.slice(8, 10));
  const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, "0")}-${String(Math.min(want, last)).padStart(2, "0")}`;
}
export function dayDiff(a: string, b: string) {
  return Math.round((Date.parse(a + "T12:00:00Z") - Date.parse(b + "T12:00:00Z")) / 86400e3);
}
export const longDay = (day: string) =>
  new Date(day + "T12:00:00Z").toLocaleDateString("en-NZ", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
export const monthYear = (day: string) =>
  new Date(day + "T12:00:00Z").toLocaleDateString("en-NZ", { timeZone: "UTC", month: "long", year: "numeric" });
export const cents = (dollars: number) => Math.round(Number(dollars) * 100);
export const fmt = (n: number) =>
  "$" + Number(n || 0).toLocaleString("en-NZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function totals(amount: number, addGst: boolean) {
  const a = Math.round(Number(amount) * 100) / 100;
  const gst = addGst ? Math.round(a * GST_RATE * 100) / 100 : 0;
  return { amount: a, gst, total: Math.round((a + gst) * 100) / 100 };
}

// The invoices a client should have drafted by `today`: every due date from
// next_date that's within `daysBefore` days. Returns the drafts and the new next_date.
export function plan(b: { next_date: string | null; amount: number | null; add_gst?: boolean }, today: string, daysBefore: number, dom?: number) {
  const out: { due_date: string; period_label: string; amount: number; gst: number; total: number }[] = [];
  if (!b.next_date || !(Number(b.amount) > 0)) return { drafts: out, next_date: b.next_date };
  let next = b.next_date;
  const day = dom || Number(b.next_date.slice(8, 10));
  for (let i = 0; i < 24 && dayDiff(next, today) <= daysBefore; i++) {
    out.push({ due_date: next, period_label: `${monthYear(next)}`, ...totals(Number(b.amount), b.add_gst !== false) });
    next = addMonth(next, day);
  }
  return { drafts: out, next_date: next };
}

// Reminder emails for an unpaid invoice: 3 days before, on the day, then every day it's
// overdue for two weeks (Max, 3 Dec 2026). Only the latest one due is sent (a missed run
// doesn't send two at once), and nothing for a step missed by more than 2 days.
// Skips "3 days before" when the invoice only went out a day or two ago.
export const LATE_DAYS = 14;
export const STEPS = [
  { step: "before3", at: -3 },
  { step: "due", at: 0 },
  ...Array.from({ length: LATE_DAYS }, (_, i) => ({ step: `late${i + 1}`, at: i + 1 })),
];
export function dueSteps(inv: { due_date: string; sent_at?: string | null }, today: string) {
  const sentDay = inv.sent_at ? nzDay(new Date(inv.sent_at)) : null;
  const ok = STEPS.filter(s => {
    const day = addDays(inv.due_date, s.at);
    if (day > today) return false;
    if (dayDiff(today, day) > 2) return false;
    if (s.step === "before3" && sentDay && dayDiff(inv.due_date, sentDay) <= 4) return false;
    return true;
  }).map(s => s.step);
  return ok.slice(-1);
}

// Who to greet: a person's name after " - " on the billing name ("A and B Concrete Ltd -
// Tamure" -> Tamure), else the billing name when it looks like a person (no digits, no trade /
// company words), else a short first name from their email (ollie@360civils.co.nz -> Ollie;
// not shared inboxes or long joined-up ones like tamureratahi@), else "there".
const SHARED = /^(accounts?|admin|info|hello|hi|office|billing|invoices?|contact|sales|enquiries|enquiry|team|support|mail|reception|jobs|payments?|finance|no-?reply)$/i;
const BIZ = /\b(ltd|limited|build|builders?|building|civils?|concrete|construction|contracting|contractors?|services|group|plumbing|electrical|roofing|painting|plastering|landscap\w*|fencing|company|co|nz|homes|projects|solutions|trust|holdings)\b/i;
const person = (n: string) => !!n && !/@|\d/.test(n) && !BIZ.test(n) && n.split(/\s+/).length <= 3;
export function firstName(name?: string | null, email?: string | null) {
  const n = String(name || "").trim();
  const after = n.includes(" - ") ? n.split(" - ").pop()!.trim() : "";
  if (person(after)) return after.split(/\s+/)[0];
  if (person(n)) return n.split(/\s+/)[0];
  const local = String(email || "").split("@")[0].split(/[._+-]/)[0];
  if (/^[a-z]{2,10}$/i.test(local) && !SHARED.test(local)) return local[0].toUpperCase() + local.slice(1).toLowerCase();
  return "there";
}

// Links are written "[Label](url)": send-scheduled-emails makes them buttons.
const btn = (label: string, url: string) => `[${label}](${url})`;

// The email that carries a new invoice (clients without a saved card / bank): the invoice
// PDF attached (and linked), and one pay link that saves their card / bank and pays this
// month in the same step, so later months come out by themselves.
export function invoiceEmail(o: { name?: string | null; email?: string | null; business: string; total: number; due: string; period: string; payUrl: string; pdfUrl?: string | null; attached?: boolean }) {
  const lines = [
    `Hi ${firstName(o.name, o.email)},`,
    "",
    `Here's your Mr Priceless invoice for ${o.period}: ${fmt(o.total)} incl. GST, due ${longDay(o.due)}.${o.attached ? " It's attached to this email." : ""}`,
  ];
  if (o.pdfUrl) lines.push("", btn("View the invoice (PDF)", o.pdfUrl));
  lines.push(
    "",
    "Pay it here, by card or bank (through Stripe):",
    btn(`Pay ${fmt(o.total)}`, o.payUrl),
    "",
    "Your card or bank is saved when you pay, so from next month it comes out by itself on the same date - you'll just get the invoice and a receipt by email.",
    "",
    "Any questions, just reply to this email.", "", "Thanks,", "The Mr Priceless team",
  );
  return { subject: `Mr Priceless invoice - ${o.period} - ${fmt(o.total)}`, body: lines.join("\n") };
}

// Sent once an invoice is paid, so they have it for their records.
export function paidEmail(o: { name?: string | null; email?: string | null; total: number; period: string; pdfUrl?: string | null; method?: string | null; attached?: boolean }) {
  const lines = [
    `Hi ${firstName(o.name, o.email)},`,
    "",
    `Thanks - your Mr Priceless invoice for ${o.period} (${fmt(o.total)} incl. GST) is paid${o.method ? ` from your ${o.method}` : ""}.${o.attached ? " The invoice is attached for your records." : ""}`,
  ];
  if (o.pdfUrl) lines.push("", btn("View the invoice (PDF)", o.pdfUrl));
  lines.push("", "Any questions, just reply to this email.", "", "Thanks,", "The Mr Priceless team");
  return { subject: `Paid - Mr Priceless invoice for ${o.period}`, body: lines.join("\n") };
}

// Reminder wording for each step.
export function reminderLine(step: string, o: { due: string; period: string; amt: string }) {
  const inv = `your Mr Priceless invoice for ${o.period} (${o.amt} incl. GST)`;
  const cap = inv[0].toUpperCase() + inv.slice(1);
  if (step === "before3") return [`Reminder: invoice due ${longDay(o.due)} - ${o.amt}`, `Just a heads up - ${inv} is due on ${longDay(o.due)}.`];
  const late = Number((/^late(\d+)$/.exec(step) || [])[1] || 0);
  if (!late) return [`Invoice due today - ${o.amt}`, `${cap} is due today.`];
  if (late === 1) return [`Overdue invoice - ${o.amt}`, `${cap} was due yesterday (${longDay(o.due)}) and hasn't come through yet.`];
  if (late < 7) return [`Overdue invoice - ${o.amt} (${late} days late)`, `${cap} was due on ${longDay(o.due)} and is now ${late} days overdue.`];
  if (late === 7) return [`Overdue invoice - ${o.amt} (a week late)`, `${cap} is now a week overdue. Could you sort it today, or reply and let us know what's happening?`];
  if (late < LATE_DAYS) return [`Overdue invoice - ${o.amt} (${late} days late)`, `${cap} is now ${late} days overdue. Please pay it today, or reply and let us know what's happening.`];
  return [`Final reminder: invoice two weeks overdue - ${o.amt}`, `${cap} is now two weeks overdue, and this is our last reminder by email. Please pay it today, or reply so we can sort it out together.`];
}

export function reminderEmail(step: string, o: { name?: string | null; email?: string | null; total: number; due: string; period: string; payUrl: string; failed?: boolean }) {
  const amt = fmt(o.total);
  const [subject, opener] = reminderLine(step, { due: o.due, period: o.period, amt });
  const lines = [`Hi ${firstName(o.name, o.email)},`, "", opener, ""];
  if (o.failed) lines.push("We tried to take it from your saved card / bank but it didn't go through. You can pay with the same one again or a different one here:");
  else lines.push("Pay it here - your card or bank is saved at the same time, so next month comes out by itself:");
  lines.push(btn(`Pay ${amt}`, o.payUrl));
  lines.push("", "If you've already paid, thanks - ignore this one.", "", "Thanks,", "The Mr Priceless team");
  return { subject, body: lines.join("\n") };
}

// A saved card / bank in words.
export function methodLabel(pm: any) {
  if (!pm || typeof pm !== "object") return null;
  if (pm.card) return `${pm.card.brand ? pm.card.brand[0].toUpperCase() + pm.card.brand.slice(1) : "Card"} ${pm.card.last4 || ""}`.trim();
  const bank = pm.au_becs_debit || pm.nz_bank_account || pm.us_bank_account || pm.bacs_debit || pm.sepa_debit;
  if (bank) return `Bank account ••${bank.last4 || ""}`;
  return pm.type ? String(pm.type).replace(/_/g, " ") : "Saved payment method";
}

// Stripe invoice -> our status.
export function statusFromStripe(inv: any) {
  if (!inv) return null;
  if (inv.status === "paid") return "paid";
  if (inv.status === "void" || inv.status === "uncollectible") return "void";
  const pi = typeof inv.payment_intent === "object" ? inv.payment_intent : null;
  if (pi && ["processing", "succeeded"].includes(pi.status)) return "sent";   // bank debits take a few days
  if (inv.status === "open" && Number(inv.attempt_count) > 0 && !inv.paid) return "failed";
  return "sent";
}
