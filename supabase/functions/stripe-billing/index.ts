// Edge Function: stripe-billing - monthly invoices through Stripe (Max, 2 Dec 2026; sql/149).
//
//   Scheduled (pg_cron hourly, header x-cron-secret = app_secrets stripe_billing_cron_secret):
//     1. drafts each billed client's invoice `days_before` days before it's due (status waiting)
//     2. approves the waiting ones by itself when auto_send is on
//     3. makes the approved ones in Stripe: charged to their saved card / bank on the due
//        date when they have one, else straight away with our pay link (below), which we email
//   ...and emails a "Paid, thanks" with the invoice PDF whenever one is paid
//     4. checks sent invoices for payment, and queues reminder emails for unpaid ones
//        (3 days before, on the day, then every day it's overdue for two weeks), sent by themselves when auto_remind is on
//   Signed-in full-access team member, body { action }:
//     run | approve { ids } | skip { id } | unskip { id } | retry { id } |
//     remind { id } | skip_reminder { id } | check { client_id }
//   Anyone, GET ?pay=<client's save_token> (old ?save= links too): one step that saves their
//     card / bank (Checkout, setup mode) and then pays their oldest unpaid invoice with it
//     (GET ?done=<checkout session>), then billing/saved.html. Max, 3 Dec 2026: clients won't
//     click a second "save your card" link when a pay-once link sits right beside it.
//
// Needs STRIPE_API_KEY with Write on Customers, Invoices, Payment Intents and Checkout
// Sessions. Emails go out through scheduled_emails (send-scheduled-emails). Logs: counts only.

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  nzDay, nzHour, plan, dueSteps, invoiceEmail, reminderEmail, methodLabel,
  statusFromStripe, cents, monthYear, SITE, paidEmail,
} from "./logic.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } });
const page = (msg: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mr Priceless</title><body style="font-family:Arial,sans-serif;background:#0d0c0a;color:#f3ead7;display:grid;place-items:center;min-height:90vh;margin:0;padding:16px;text-align:center"><div><h2 style="color:#d8b25a">Mr Priceless</h2><p>${msg}</p></div>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

const STRIPE = "https://api.stripe.com/v1";
const STRIPE_VERSION = "2024-06-20";
const BUDGET_MS = 100e3;

class StripeErr extends Error { constructor(msg: string, public status = 0, public code = "") { super(msg); } }
function plainErr(e: any, status: number) {
  if (status === 401) return "Stripe didn't accept the key - check STRIPE_API_KEY.";
  if (status === 403) return "The Stripe key can't make invoices yet - it needs Write on Customers, Invoices, Payment Intents and Checkout Sessions.";
  return String(e?.message || `Stripe returned ${status}`).slice(0, 240);
}
function form(params: Record<string, unknown>, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => typeof x === "object" ? form(x as any, `${key}[${i}]`, out) : out.append(`${key}[]`, String(x)));
    else if (typeof v === "object") form(v as any, key, out);
    else out.append(key, String(v));
  }
  return out;
}
async function stripe(method: string, path: string, params: Record<string, unknown> = {}, idem?: string) {
  const key = Deno.env.get("STRIPE_API_KEY") || "";
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, "Stripe-Version": STRIPE_VERSION };
  let url = `${STRIPE}/${path}`, body: string | undefined;
  if (method === "GET") { const q = form(params).toString(); if (q) url += "?" + q; }
  else { body = form(params).toString(); headers["Content-Type"] = "application/x-www-form-urlencoded"; }
  if (idem) headers["Idempotency-Key"] = idem;
  const res = await fetch(url, { method, headers, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new StripeErr(plainErr(data?.error, res.status), res.status, data?.error?.code || "");
  return data;
}

// deno-lint-ignore no-explicit-any
type Admin = any;
const nowIso = () => new Date().toISOString();

async function settingsOf(admin: Admin) {
  const { data } = await admin.from("stripe_billing_settings").select("*").eq("id", 1).maybeSingle();
  return data || { auto_send: false, auto_remind: false, days_before: 5 };
}
const fnUrl = () => `${Deno.env.get("SUPABASE_URL")}/functions/v1/stripe-billing`;
function payUrl(token?: string | null) {
  return token && Deno.env.get("SUPABASE_URL") ? `${fnUrl()}?pay=${encodeURIComponent(token)}` : null;
}

// The invoice PDF from Stripe, as base64 for an email attachment (null if it can't be had).
async function pdfB64(url?: string | null) {
  if (!url) return null;
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length < 100 || buf.length > 8e6 || String.fromCharCode(...buf.slice(0, 4)) !== "%PDF") return null;
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(bin);
  } catch { return null; }
}
const pdfName = (inv: any) => `Mr Priceless invoice - ${inv.period_label || monthYear(inv.due_date)}.pdf`;

// "Paid, thanks" + the invoice PDF, once per invoice.
async function sendPaidEmail(admin: Admin, inv: any) {
  const { data: done } = await admin.from("scheduled_emails").select("id").eq("kind", "stripe_paid").eq("record_id", inv.id).limit(1);
  if (done?.length) return;
  const { data: b } = await admin.from("stripe_billing").select("email,bill_name,saved_method").eq("client_id", inv.client_id).maybeSingle();
  const to = inv.email || b?.email;
  if (!to) return;
  const pdf = await pdfB64(inv.stripe_pdf);
  const e = paidEmail({ name: b?.bill_name || inv.bill_name, email: to, total: Number(inv.total), period: inv.period_label || monthYear(inv.due_date), pdfUrl: inv.stripe_pdf, method: inv.method || b?.saved_method, attached: !!pdf });
  await admin.from("scheduled_emails").insert({ kind: "stripe_paid", client_id: inv.client_id, record_id: inv.id, to_email: to, subject: e.subject, body: e.body, send_at: nowIso(), created_by: "Stripe invoicing", ...(pdf ? { attachment_name: pdfName(inv), attachment_b64: pdf } : {}) });
}

// Their Stripe customer: the one we made / found before, one linked to the client, one with
// the same email, else a new one.
async function ensureCustomer(admin: Admin, b: any, client: any) {
  if (b.stripe_customer_id) return b.stripe_customer_id as string;
  let id: string | null = null;
  const { data: linked } = await admin.from("stripe_customers").select("id").eq("client_id", b.client_id).limit(1);
  if (linked?.[0]) id = linked[0].id;
  const email = String(b.email || "").trim();
  if (!id && email) {
    const { data: same } = await admin.from("stripe_customers").select("id").ilike("email", email.replace(/[%_\\]/g, "\\$&")).limit(1);
    if (same?.[0]) id = same[0].id;
  }
  if (!id) {
    const cus = await stripe("POST", "customers", { name: b.bill_name || client?.name || undefined, email: email || undefined, metadata: { crm_client_id: b.client_id } }, `crm-cus-${b.client_id}`);
    id = cus.id;
  }
  await admin.from("stripe_billing").update({ stripe_customer_id: id }).eq("client_id", b.client_id);
  b.stripe_customer_id = id;
  return id as string;
}

// Their saved card / bank, made the default for invoices. null when there isn't one.
async function savedMethod(admin: Admin, b: any) {
  if (!b.stripe_customer_id) return null;
  const cus = await stripe("GET", `customers/${b.stripe_customer_id}`, { expand: ["invoice_settings.default_payment_method"] });
  let pm = typeof cus?.invoice_settings?.default_payment_method === "object" ? cus.invoice_settings.default_payment_method : null;
  if (!pm) {
    const list = await stripe("GET", "payment_methods", { customer: b.stripe_customer_id, limit: 10 });
    pm = (list?.data || [])[0] || null;
    if (pm) await stripe("POST", `customers/${b.stripe_customer_id}`, { invoice_settings: { default_payment_method: pm.id } });
  }
  const label = pm ? methodLabel(pm) : null;
  await admin.from("stripe_billing").update({ saved_method: label, saved_checked_at: nowIso() }).eq("client_id", b.client_id);
  b.saved_method = label;
  return pm ? { id: pm.id as string, label } : null;
}

// 1. Drafts.
async function draft(admin: Admin, s: any, today: string) {
  const { data: rows } = await admin.from("stripe_billing").select("*").eq("on_stripe", true);
  let made = 0;
  for (const b of rows || []) {
    const p = plan(b, today, Number(s.days_before ?? 5));
    if (!p.drafts.length) continue;
    const { data: client } = await admin.from("clients").select("name").eq("id", b.client_id).maybeSingle();
    for (const d of p.drafts) {
      const { error } = await admin.from("stripe_invoices_out").insert({
        client_id: b.client_id, due_date: d.due_date, period_label: d.period_label, amount: d.amount, gst: d.gst, total: d.total,
        currency: b.currency || "nzd", email: b.email, bill_name: b.bill_name || client?.name || null,
      });
      if (!error) made++;
      else if (!/duplicate|unique/i.test(error.message)) throw new Error("Couldn't save a draft invoice: " + error.message);
    }
    await admin.from("stripe_billing").update({ next_date: p.next_date }).eq("client_id", b.client_id);
  }
  return made;
}

// 3. Make one approved invoice in Stripe.
async function sendOne(admin: Admin, s: any, inv: any, today: string) {
  const { data: b } = await admin.from("stripe_billing").select("*").eq("client_id", inv.client_id).maybeSingle();
  if (!b) throw new Error("This client isn't set up for Stripe invoices any more.");
  const { data: client } = await admin.from("clients").select("name").eq("id", inv.client_id).maybeSingle();
  const email = inv.email || b.email;
  const customer = await ensureCustomer(admin, { ...b, email }, client);
  const pm = await savedMethod(admin, b);
  // Saved card / bank: wait for the due date, then charge it. No email from us - Stripe sends the receipt.
  if (pm && inv.due_date > today) return { waiting: true };
  if (!pm && !email) throw new Error("No email to send the invoice to - add one on their billing.");
  const auto = !!pm;
  // A run that died half way may have left an invoice behind: clear a draft, use an open one.
  if (inv.stripe_invoice_id) {
    const old = await stripe("GET", `invoices/${inv.stripe_invoice_id}`).catch(() => null);
    if (old?.status === "draft") await stripe("DELETE", `invoices/${inv.stripe_invoice_id}`).catch(() => null);
    else if (old && old.status !== "void") return finishSent(admin, s, inv, old, auto, pm, b);
  }
  const period = inv.period_label || monthYear(inv.due_date);
  const dueUnix = Math.max(Math.floor(Date.parse(inv.due_date + "T23:00:00+13:00") / 1000), Math.floor(Date.now() / 1000) + 86400);
  const created = await stripe("POST", "invoices", {
    customer, currency: inv.currency || "nzd", auto_advance: auto ? "true" : "false",
    collection_method: auto ? "charge_automatically" : "send_invoice",
    ...(auto ? { default_payment_method: pm!.id } : { due_date: dueUnix }),
    pending_invoice_items_behavior: "exclude",
    description: `Mr Priceless - marketing for ${period}`,
    ...(s.gst_number ? { custom_fields: [{ name: "GST number", value: String(s.gst_number).slice(0, 30) }] } : {}),
    metadata: { crm_invoice_id: inv.id, crm_client_id: inv.client_id },
  }, `crm-inv-${inv.id}-${inv.updated_at || ""}`);
  await admin.from("stripe_invoices_out").update({ stripe_invoice_id: created.id }).eq("id", inv.id);
  await stripe("POST", "invoiceitems", { customer, invoice: created.id, currency: inv.currency || "nzd", amount: cents(inv.amount), description: `Marketing retainer - ${period}` }, `crm-item-${inv.id}-${created.id}`);
  if (Number(inv.gst) > 0) await stripe("POST", "invoiceitems", { customer, invoice: created.id, currency: inv.currency || "nzd", amount: cents(inv.gst), description: "GST (15%)" }, `crm-gst-${inv.id}-${created.id}`);
  let fin = await stripe("POST", `invoices/${created.id}/finalize`, { auto_advance: auto ? "true" : "false" });
  if (auto) {
    try { fin = await stripe("POST", `invoices/${created.id}/pay`, { expand: ["payment_intent"] }); }
    catch (e) {
      // Declined: Stripe keeps trying by itself; we show it as failed and remind them with the pay link.
      fin = await stripe("GET", `invoices/${created.id}`, { expand: ["payment_intent"] }).catch(() => fin);
      fin._why = (e as Error).message;
    }
  }
  return finishSent(admin, s, inv, fin, auto, pm, b);
}
async function finishSent(admin: Admin, s: any, inv: any, si: any, auto: boolean, pm: any, b: any) {
  const status = statusFromStripe(si) || "sent";
  await admin.from("stripe_invoices_out").update({
    status, how: auto ? "auto_charge" : "pay_link", method: pm?.label || null,
    stripe_invoice_id: si.id, stripe_url: si.hosted_invoice_url || null, stripe_pdf: si.invoice_pdf || null, stripe_status: si.status || null,
    sent_at: nowIso(), paid_at: status === "paid" ? nowIso() : null, error: status === "failed" ? (si._why || "Their card / bank didn't go through.") : null, updated_at: nowIso(),
  }).eq("id", inv.id);
  if (status === "paid") await sendPaidEmail(admin, { ...inv, stripe_pdf: si.invoice_pdf || null, method: pm?.label || null });
  if (!auto && si.hosted_invoice_url) {
    const pdf = await pdfB64(si.invoice_pdf);
    const e = invoiceEmail({ name: b.bill_name || inv.bill_name, email: inv.email || b.email, business: inv.bill_name || "", total: Number(inv.total), due: inv.due_date, period: inv.period_label || monthYear(inv.due_date), payUrl: payUrl(b.save_token) || si.hosted_invoice_url, pdfUrl: si.invoice_pdf || null, attached: !!pdf });
    await admin.from("scheduled_emails").insert({ kind: "stripe_invoice", client_id: inv.client_id, record_id: inv.id, to_email: inv.email || b.email, subject: e.subject, body: e.body, send_at: nowIso(), created_by: "Stripe invoicing", ...(pdf ? { attachment_name: pdfName(inv), attachment_b64: pdf } : {}) });
  }
  return { sent: true, status };
}

async function sendApproved(admin: Admin, s: any, today: string, started: number, only?: string[]) {
  // Anything stuck "sending" for 10+ minutes (a run that died) goes back in line.
  await admin.from("stripe_invoices_out").update({ status: "approved" }).eq("status", "sending").lt("updated_at", new Date(Date.now() - 10 * 60e3).toISOString());
  let q = admin.from("stripe_invoices_out").select("*").eq("status", "approved").order("due_date").limit(40);
  if (only?.length) q = q.in("id", only);
  const { data: rows } = await q;
  let sent = 0, failed = 0, waiting = 0;
  for (const inv of rows || []) {
    if (Date.now() - started > BUDGET_MS) break;
    const stamp = nowIso();
    const { data: claimed } = await admin.from("stripe_invoices_out").update({ status: "sending", updated_at: stamp }).eq("id", inv.id).eq("status", "approved").select("id");
    if (!claimed?.length) continue;
    try {
      const r = await sendOne(admin, s, { ...inv, updated_at: inv.updated_at }, today);
      if ((r as any).waiting) { waiting++; await admin.from("stripe_invoices_out").update({ status: "approved", updated_at: stamp }).eq("id", inv.id); }
      else sent++;
    } catch (e) {
      failed++;
      await admin.from("stripe_invoices_out").update({ status: "failed", error: String((e as Error).message || e).slice(0, 300), updated_at: nowIso() }).eq("id", inv.id);
    }
  }
  return { sent, failed, waiting };
}

// 4. Payments in, and reminders out.
async function refresh(admin: Admin, started: number) {
  const { data: rows } = await admin.from("stripe_invoices_out").select("*").in("status", ["sent", "failed"]).not("stripe_invoice_id", "is", null).order("due_date").limit(60);
  let paid = 0;
  for (const r of rows || []) {
    if (Date.now() - started > BUDGET_MS) break;
    try {
      const si = await stripe("GET", `invoices/${r.stripe_invoice_id}`, { expand: ["payment_intent"] });
      const st = statusFromStripe(si);
      if (st && st !== r.status) {
        await admin.from("stripe_invoices_out").update({ status: st, stripe_status: si.status, paid_at: st === "paid" ? (si.status_transitions?.paid_at ? new Date(si.status_transitions.paid_at * 1000).toISOString() : nowIso()) : null, error: st === "failed" ? (si.payment_intent?.last_payment_error?.message || "Their card / bank didn't go through.") : null, updated_at: nowIso() }).eq("id", r.id);
        if (st === "paid") { paid++; await sendPaidEmail(admin, { ...r, stripe_pdf: si.invoice_pdf || r.stripe_pdf }).catch(() => null); }
      }
    } catch { /* try again next hour */ }
  }
  return paid;
}
async function sendReminder(admin: Admin, rem: any, by: string) {
  const { data: inv } = await admin.from("stripe_invoices_out").select("*").eq("id", rem.invoice_id).maybeSingle();
  if (!inv || !["sent", "failed"].includes(inv.status) || !inv.stripe_url) {
    await admin.from("stripe_invoice_reminders").update({ status: "skipped", decided_by: "Already paid" }).eq("id", rem.id);
    return false;
  }
  const { data: b } = await admin.from("stripe_billing").select("email,bill_name,save_token,saved_method").eq("client_id", inv.client_id).maybeSingle();
  const to = inv.email || b?.email;
  if (!to) throw new Error("No email for this client.");
  const e = reminderEmail(rem.step, { name: b?.bill_name || inv.bill_name, email: to, total: Number(inv.total), due: inv.due_date, period: inv.period_label || monthYear(inv.due_date), payUrl: payUrl(b?.save_token) || inv.stripe_url, failed: inv.status === "failed" });
  const { data: em } = await admin.from("scheduled_emails").insert({ kind: "stripe_reminder", client_id: inv.client_id, record_id: rem.id, to_email: to, subject: e.subject, body: e.body, send_at: nowIso(), created_by: by }).select("id").maybeSingle();
  await admin.from("stripe_invoice_reminders").update({ status: "sent", sent_at: nowIso(), email_id: em?.id || null, decided_by: by }).eq("id", rem.id);
  return true;
}
async function reminders(admin: Admin, s: any, today: string) {
  if (nzHour() < 9) return { queued: 0, sent: 0 };
  const { data: rows } = await admin.from("stripe_invoices_out").select("id,due_date,sent_at,how,status").in("status", ["sent", "failed"]).limit(200);
  let queued = 0, sent = 0;
  for (const inv of rows || []) {
    // A saved card / bank that's going through needs no nudging; a failed one does.
    if (inv.how === "auto_charge" && inv.status !== "failed") continue;
    for (const step of dueSteps(inv, today)) {
      const { data: rem, error } = await admin.from("stripe_invoice_reminders").insert({ invoice_id: inv.id, step }).select("*").maybeSingle();
      if (error || !rem) continue;   // already there
      queued++;
      // A newer reminder replaces any older one still waiting for Send.
      await admin.from("stripe_invoice_reminders").update({ status: "skipped", decided_by: "Newer reminder" }).eq("invoice_id", inv.id).eq("status", "waiting").neq("id", rem.id);
      if (s.auto_remind && await sendReminder(admin, rem, "Automatic").catch(() => false)) sent++;
    }
  }
  // Paid since: drop reminders still waiting.
  const { data: open } = await admin.from("stripe_invoice_reminders").select("id,invoice_id").eq("status", "waiting").limit(200);
  for (const r of open || []) {
    const { data: inv } = await admin.from("stripe_invoices_out").select("status").eq("id", r.invoice_id).maybeSingle();
    if (!inv || !["sent", "failed"].includes(inv.status)) await admin.from("stripe_invoice_reminders").update({ status: "skipped", decided_by: "Paid" }).eq("id", r.id);
  }
  return { queued, sent };
}

// Deleting an invoice (Rocky, 8 Dec 2026: "Delete this and allow me to delete in future"). One that's in
// Stripe is voided there first (a draft is deleted), so its pay link stops working and nothing more goes
// out; then it and its reminders leave the list. A paid one can't be deleted (refund it in Stripe).
async function dropInvoice(admin: Admin, inv: any) {
  if (inv.status === "paid") throw new Error("It's been paid, so it can't be deleted - refund it in Stripe if it shouldn't have been.");
  if (inv.status === "sending") throw new Error("It's going to Stripe right now - try again in a minute.");
  if (inv.stripe_invoice_id) {
    if (!Deno.env.get("STRIPE_API_KEY")) throw new Error("The Stripe key isn't set up yet.");
    let si: any = null;
    try { si = await stripe("GET", `invoices/${inv.stripe_invoice_id}`); }
    catch (e) { if ((e as StripeErr).status !== 404) throw e; }
    if (si?.status === "paid") {
      await admin.from("stripe_invoices_out").update({ status: "paid", stripe_status: "paid", paid_at: nowIso(), updated_at: nowIso() }).eq("id", inv.id);
      throw new Error("It's just been paid, so it can't be deleted.");
    }
    if (si?.status === "draft") await stripe("DELETE", `invoices/${inv.stripe_invoice_id}`);
    else if (si && (si.status === "open" || si.status === "uncollectible")) await stripe("POST", `invoices/${inv.stripe_invoice_id}/void`);
  }
  await admin.from("stripe_invoice_reminders").delete().eq("invoice_id", inv.id);
  await admin.from("stripe_invoices_out").delete().eq("id", inv.id);
}
// Our own team's tests (anything billed to an @mrpriceless.com email, or one with "maximus" in it - the
// same rule the app uses, stDropTests): monthly invoices switched off and unpaid invoices deleted.
const TEST_EMAIL = /@mrpriceless\.com$|maximus/i;
async function dropTests(admin: Admin) {
  const { data: bills } = await admin.from("stripe_billing").select("client_id, email, on_stripe");
  const testClients = new Set((bills || []).filter((b: any) => TEST_EMAIL.test(String(b.email || "").trim())).map((b: any) => b.client_id));
  const off = (bills || []).filter((b: any) => b.on_stripe && testClients.has(b.client_id)).map((b: any) => b.client_id);
  if (off.length) await admin.from("stripe_billing").update({ on_stripe: false, updated_at: nowIso(), updated_by: "Team test - switched off" }).in("client_id", off);
  const { data: invs } = await admin.from("stripe_invoices_out").select("*").not("status", "in", "(paid,sending)").limit(500);
  let dropped = 0;
  for (const inv of invs || []) {
    if (!TEST_EMAIL.test(String(inv.email || "").trim()) && !testClients.has(inv.client_id)) continue;
    try { await dropInvoice(admin, inv); dropped++; } catch (e) { console.log("couldn't delete a test invoice: " + String((e as Error).message || e).slice(0, 120)); }
  }
  return { test_billing_off: off.length, test_invoices_deleted: dropped };
}

async function run(admin: Admin) {
  const started = Date.now(), today = nzDay();
  const s = await settingsOf(admin);
  const out: Record<string, unknown> = { connected: !!Deno.env.get("STRIPE_API_KEY") };
  try {
    Object.assign(out, await dropTests(admin));
    out.drafted = await draft(admin, s, today);
    if (s.auto_send) {
      const { data } = await admin.from("stripe_invoices_out").update({ status: "approved", approved_by: "Automatic", approved_at: nowIso(), updated_at: nowIso() }).eq("status", "waiting").select("id");
      out.auto_approved = data?.length || 0;
    }
    if (out.connected) {
      Object.assign(out, await sendApproved(admin, s, today, started));
      out.paid = await refresh(admin, started);
      // Clients who haven't saved a card / bank yet: check if they have since.
      const { data: unsaved } = await admin.from("stripe_billing").select("*").eq("on_stripe", true).is("saved_method", null).not("stripe_customer_id", "is", null).limit(30);
      for (const b of unsaved || []) await savedMethod(admin, b).catch(() => null);
      out.charged_saved = await chargeSaved(admin, today, started);
    }
    out.reminders = await reminders(admin, s, today);
    await admin.from("stripe_billing_settings").update({ last_run_at: nowIso(), last_error: null }).eq("id", 1);
  } catch (e) {
    out.error = String((e as Error).message || e).slice(0, 300);
    await admin.from("stripe_billing_settings").update({ last_run_at: nowIso(), last_error: out.error }).eq("id", 1);
  }
  console.log("stripe billing: " + JSON.stringify(out));
  return out;
}

// Pay one sent invoice with a card / bank they've saved. Returns our new status.
async function payWith(admin: Admin, inv: any, pmId: string, label: string | null) {
  let si: any;
  let why = "";
  try { si = await stripe("POST", `invoices/${inv.stripe_invoice_id}/pay`, { payment_method: pmId, expand: ["payment_intent"] }, `crm-pay-${inv.id}-${pmId}`); }
  catch (e) {
    why = (e as Error).message;
    si = await stripe("GET", `invoices/${inv.stripe_invoice_id}`, { expand: ["payment_intent"] }).catch(() => null);
  }
  const st = si?.status === "open" && why ? "failed" : (statusFromStripe(si) || "failed");
  await admin.from("stripe_invoices_out").update({
    status: st, stripe_status: si?.status || null, method: label, stripe_pdf: si?.invoice_pdf || inv.stripe_pdf || null,
    paid_at: st === "paid" ? nowIso() : null, error: st === "failed" ? (why || "Their card / bank didn't go through.") : null, updated_at: nowIso(),
  }).eq("id", inv.id);
  if (st === "paid") await sendPaidEmail(admin, { ...inv, stripe_pdf: si?.invoice_pdf || inv.stripe_pdf, method: label }).catch(() => null);
  return st;
}

// A pay-link invoice whose client has since saved a card / bank (they paid through our link
// but closed the page before it came back here): take it on or after its due date.
async function chargeSaved(admin: Admin, today: string, started: number) {
  const { data: rows } = await admin.from("stripe_invoices_out").select("*").eq("status", "sent").eq("how", "pay_link").lte("due_date", today).not("stripe_invoice_id", "is", null).limit(30);
  let n = 0;
  for (const inv of rows || []) {
    if (Date.now() - started > BUDGET_MS) break;
    const { data: b } = await admin.from("stripe_billing").select("*").eq("client_id", inv.client_id).maybeSingle();
    if (!b?.saved_method || !b.stripe_customer_id) continue;
    const pm = await savedMethod(admin, b).catch(() => null);
    if (!pm) continue;
    const si = await stripe("GET", `invoices/${inv.stripe_invoice_id}`).catch(() => null);
    if (si?.status !== "open") continue;
    if (await payWith(admin, inv, pm.id, pm.label).catch(() => null) === "paid") n++;
  }
  return n;
}

// GET ?pay=<token> (or the older ?save=): Stripe's page to save a card / bank, which then pays
// their oldest unpaid invoice. With nothing to pay, it just saves the card / bank.
async function payPage(admin: Admin, token: string) {
  if (!/^[a-f0-9]{20,80}$/i.test(token)) return page("That link isn't right - ask us for a new one.", 400);
  const { data: b } = await admin.from("stripe_billing").select("*").eq("save_token", token).maybeSingle();
  if (!b || !b.on_stripe) return page("That link has expired - ask us for a new one.", 404);
  if (!Deno.env.get("STRIPE_API_KEY")) return page("This isn't switched on yet - please try again later.", 503);
  try {
    const { data: open } = await admin.from("stripe_invoices_out").select("*").eq("client_id", b.client_id).in("status", ["sent", "failed"]).not("stripe_invoice_id", "is", null).order("due_date").limit(1);
    const inv = open?.[0] || null;
    if (inv) {
      const si = await stripe("GET", `invoices/${inv.stripe_invoice_id}`).catch(() => null);
      if (si?.status === "paid") {
        await admin.from("stripe_invoices_out").update({ status: "paid", stripe_status: "paid", paid_at: nowIso(), updated_at: nowIso() }).eq("id", inv.id);
        await sendPaidEmail(admin, { ...inv, stripe_pdf: si.invoice_pdf || inv.stripe_pdf }).catch(() => null);
        return new Response(null, { status: 303, headers: { Location: `${SITE}billing/saved.html?paid=1` } });
      }
    }
    if (!inv && b.saved_method) return new Response(null, { status: 303, headers: { Location: `${SITE}billing/saved.html?uptodate=1` } });
    const { data: client } = await admin.from("clients").select("name").eq("id", b.client_id).maybeSingle();
    const customer = await ensureCustomer(admin, b, client);
    const amt = inv ? `$${Number(inv.total).toLocaleString("en-NZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "";
    const msg = inv
      ? `Pressing the button pays ${amt} (incl. GST) for ${inv.period_label || monthYear(inv.due_date)} now, and saves these details so each month's invoice comes out by itself on the same date. You'll get the invoice and a receipt by email each month.`
      : "These details are saved so each month's invoice comes out by itself. You'll get the invoice and a receipt by email each month.";
    const sess = await stripe("POST", "checkout/sessions", {
      mode: "setup", customer, currency: b.currency || "nzd",
      success_url: `${fnUrl()}?done={CHECKOUT_SESSION_ID}`, cancel_url: `${SITE}billing/saved.html?cancelled=1`,
      custom_text: { submit: { message: msg } },
      metadata: { crm_client_id: b.client_id, crm_invoice_id: inv?.id || "" },
      setup_intent_data: { metadata: { crm_client_id: b.client_id } },
    });
    return new Response(null, { status: 303, headers: { Location: sess.url } });
  } catch (e) {
    console.log("pay page failed: " + String((e as Error).message).slice(0, 200));
    return page("Something went wrong opening the payment page - please try again, or reply to our email and we'll sort it.", 502);
  }
}

// GET ?done=<checkout session>: back from Stripe - make the new card / bank the default and
// pay the invoice with it.
async function donePage(admin: Admin, sessionId: string) {
  const go = (q: string) => new Response(null, { status: 303, headers: { Location: `${SITE}billing/saved.html${q}` } });
  if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(sessionId)) return go("");
  try {
    const sess = await stripe("GET", `checkout/sessions/${sessionId}`);
    const clientId = sess?.metadata?.crm_client_id;
    if (sess?.status !== "complete" || !clientId || sess.mode !== "setup") return go("?cancelled=1");
    const { data: b } = await admin.from("stripe_billing").select("*").eq("client_id", clientId).maybeSingle();
    if (!b?.stripe_customer_id || b.stripe_customer_id !== sess.customer) return go("");
    // The one they just entered is the newest on their customer.
    const list = await stripe("GET", "payment_methods", { customer: b.stripe_customer_id, limit: 1 });
    const pm = (list?.data || [])[0];
    if (!pm) return go("");
    await stripe("POST", `customers/${b.stripe_customer_id}`, { invoice_settings: { default_payment_method: pm.id } });
    const label = methodLabel(pm);
    await admin.from("stripe_billing").update({ saved_method: label, saved_checked_at: nowIso() }).eq("client_id", clientId);
    const invId = sess.metadata?.crm_invoice_id;
    if (!invId) return go("");
    const { data: inv } = await admin.from("stripe_invoices_out").select("*").eq("id", invId).maybeSingle();
    if (!inv?.stripe_invoice_id || !["sent", "failed"].includes(inv.status)) return go(inv?.status === "paid" ? "?paid=1" : "");
    const st = await payWith(admin, inv, pm.id, label);
    return go(st === "paid" ? "?paid=1" : st === "failed" ? "?failed=1" : "?processing=1");
  } catch (e) {
    console.log("done page failed: " + String((e as Error).message).slice(0, 200));
    return go("?processing=1");
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const ANON = Deno.env.get("SUPABASE_ANON_KEY");
  if (!SUPABASE_URL || !SERVICE || !ANON) return json({ error: "Server misconfigured." }, 500);
  const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });

  if (req.method === "GET") {
    const sp = new URL(req.url).searchParams;
    const done = sp.get("done"), token = sp.get("pay") || sp.get("save");
    if (done) return donePage(admin, done);
    return token ? payPage(admin, token) : page("Nothing here.", 404);
  }
  const cronHeader = req.headers.get("x-cron-secret");
  if (cronHeader) {
    const { data: secret } = await admin.from("app_secrets").select("value").eq("name", "stripe_billing_cron_secret").maybeSingle();
    if (!secret?.value || secret.value !== cronHeader) return json({ error: "Unauthorized." }, 401);
    return json(await run(admin));
  }
  const authed = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false }, global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
  const { data: userData } = await authed.auth.getUser();
  const email = userData?.user?.email;
  if (!email) return json({ error: "Unauthorized." }, 401);
  const { data: allowed } = await admin.from("allowlist").select("email, access").ilike("email", email).maybeSingle();
  if (!allowed || (allowed.access && allowed.access !== "full")) return json({ error: "Unauthorized." }, 401);
  let body: any = {};
  try { body = (await req.json()) ?? {}; } catch { body = {}; }
  const today = nzDay(), s = await settingsOf(admin), id = String(body.id || "");
  const keyOk = !!Deno.env.get("STRIPE_API_KEY");
  try {
    switch (body.action) {
      case "run": return json(await run(admin));
      case "approve": {
        const ids = (Array.isArray(body.ids) ? body.ids : [id]).map(String).filter(Boolean).slice(0, 50);
        await admin.from("stripe_invoices_out").update({ status: "approved", approved_by: email, approved_at: nowIso(), error: null, updated_at: nowIso() }).in("id", ids).in("status", ["waiting", "failed"]).is("stripe_invoice_id", null);
        if (!keyOk) return json({ ok: true, note: "Approved - it goes to Stripe once the Stripe key is set up." });
        return json({ ok: true, ...(await sendApproved(admin, s, today, Date.now(), ids)) });
      }
      case "retry": {
        await admin.from("stripe_invoices_out").update({ status: "approved", error: null, updated_at: nowIso() }).eq("id", id).eq("status", "failed");
        return json({ ok: true, ...(keyOk ? await sendApproved(admin, s, today, Date.now(), [id]) : {}) });
      }
      case "skip":
        await admin.from("stripe_invoices_out").update({ status: "skipped", approved_by: email, updated_at: nowIso() }).eq("id", id).in("status", ["waiting", "approved", "failed"]).is("stripe_invoice_id", null);
        return json({ ok: true });
      case "delete": {
        const { data: inv } = await admin.from("stripe_invoices_out").select("*").eq("id", id).maybeSingle();
        if (!inv) return json({ ok: true });
        await dropInvoice(admin, inv);
        return json({ ok: true });
      }
      case "unskip":
        await admin.from("stripe_invoices_out").update({ status: "waiting", approved_by: null, updated_at: nowIso() }).eq("id", id).eq("status", "skipped");
        return json({ ok: true });
      case "remind": {
        const { data: rem } = await admin.from("stripe_invoice_reminders").select("*").eq("id", id).eq("status", "waiting").maybeSingle();
        if (!rem) return json({ error: "That reminder has already gone or been skipped." }, 400);
        return json({ ok: await sendReminder(admin, rem, email) });
      }
      case "skip_reminder":
        await admin.from("stripe_invoice_reminders").update({ status: "skipped", decided_by: email }).eq("id", id).eq("status", "waiting");
        return json({ ok: true });
      case "check": {
        if (!keyOk) return json({ error: "The Stripe key isn't set up yet." }, 400);
        const { data: b } = await admin.from("stripe_billing").select("*").eq("client_id", String(body.client_id || "")).maybeSingle();
        if (!b) return json({ error: "Not set up for Stripe invoices." }, 400);
        const { data: client } = await admin.from("clients").select("name").eq("id", b.client_id).maybeSingle();
        if (b.email || b.stripe_customer_id) await ensureCustomer(admin, b, client);
        const pm = await savedMethod(admin, b);
        return json({ ok: true, saved_method: pm?.label || null, customer: b.stripe_customer_id || null });
      }
      default: return json({ error: "Unknown action." }, 400);
    }
  } catch (e) {
    return json({ error: String((e as Error).message || e).slice(0, 300) }, 400);
  }
});

