import { addMonth, dueSteps, plan, totals, invoiceEmail, reminderEmail, paidEmail, methodLabel, statusFromStripe, firstName } from "./logic.ts";

function eq(a: unknown, b: unknown, msg = "") {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

Deno.test("addMonth keeps the billing day", () => {
  eq(addMonth("2026-01-31"), "2026-02-28");
  eq(addMonth("2026-02-28", 31), "2026-03-31");
  eq(addMonth("2026-12-15"), "2027-01-15");
});

Deno.test("totals add 15% GST", () => {
  eq(totals(1500, true), { amount: 1500, gst: 225, total: 1725 });
  eq(totals(999.99, false), { amount: 999.99, gst: 0, total: 999.99 });
});

Deno.test("plan drafts only what's within the window", () => {
  const p = plan({ next_date: "2026-12-10", amount: 1000, add_gst: true }, "2026-12-02", 5);
  eq(p.drafts.length, 0);
  eq(p.next_date, "2026-12-10");
  const q = plan({ next_date: "2026-12-06", amount: 1000, add_gst: true }, "2026-12-02", 5);
  eq(q.drafts.map(d => d.due_date), ["2026-12-06"]);
  eq(q.next_date, "2027-01-06");
  eq(q.drafts[0].total, 1150);
  // Behind by two months: catches up, one per month.
  const r = plan({ next_date: "2026-10-01", amount: 1000 }, "2026-12-02", 5);
  eq(r.drafts.map(d => d.due_date), ["2026-10-01", "2026-11-01", "2026-12-01"]);
  eq(r.next_date, "2027-01-01");
  eq(plan({ next_date: "2026-12-01", amount: 0 }, "2026-12-02", 5).drafts.length, 0);
});

Deno.test("reminder steps", () => {
  const inv = { due_date: "2026-12-10", sent_at: "2026-12-01T20:00:00Z" };
  eq(dueSteps(inv, "2026-12-06"), []);
  eq(dueSteps(inv, "2026-12-07"), ["before3"]);
  eq(dueSteps(inv, "2026-12-08"), ["before3"]);
  eq(dueSteps(inv, "2026-12-10"), ["due"]);
  eq(dueSteps(inv, "2026-12-11"), ["late1"]);
  eq(dueSteps(inv, "2026-12-13"), ["late3"]);
  eq(dueSteps(inv, "2026-12-24"), ["late14"]);
  eq(dueSteps(inv, "2026-12-26"), ["late14"]);
  eq(dueSteps(inv, "2026-12-27"), []);
  // Sent 2 days before it's due: no "3 days before" reminder.
  eq(dueSteps({ due_date: "2026-12-10", sent_at: "2026-12-07T20:00:00Z" }, "2026-12-08"), []);
});

Deno.test("emails", () => {
  const e = invoiceEmail({ name: "Brett Smith", business: "BB Build", total: 1725, due: "2026-12-10", period: "December 2026", payUrl: "https://pay", pdfUrl: "https://pdf", attached: true });
  if (!e.body.startsWith("Hi Brett,")) throw new Error(e.body);
  if (!e.body.includes("[Pay $1,725.00](https://pay)") || !e.body.includes("(https://pdf)") || !e.body.includes("attached")) throw new Error(e.body);
  if (!reminderEmail("late14", { total: 1, due: "2026-12-10", period: "x", payUrl: "https://pay" }).subject.startsWith("Final")) throw new Error("late14");
  if (!e.subject.includes("$1,725.00")) throw new Error(e.subject);
  const r = reminderEmail("late7", { name: "", total: 100, due: "2026-12-10", period: "December 2026", payUrl: "https://pay", failed: true });
  if (!r.body.startsWith("Hi there,") || !r.body.includes("didn't go through")) throw new Error(r.body);
  eq(firstName("accounts@x.co.nz"), "there");
  eq(firstName("360 Civils", "ollie@360civils.co.nz"), "Ollie");
  eq(firstName("360 Civils", "accounts@360civils.co.nz"), "there");
  eq(firstName("BB Build", "info@bbbuild.co.nz"), "there");
  eq(firstName("Brett Smith", "info@bbbuild.co.nz"), "Brett");
  eq(firstName("Max Smith", "maximus3981@outlook.com"), "Max");
  eq(firstName("A and B Concrete Ltd - Tamure", "tamureratahi@gmail.com"), "Tamure");
  eq(firstName("A and B Concrete Ltd", "tamureratahi@gmail.com"), "there");
  const p = paidEmail({ name: "Brett", total: 1725, period: "December 2026", pdfUrl: "https://pdf", method: "Visa 4242" });
  if (!p.body.includes("https://pdf") || !p.body.includes("Visa 4242")) throw new Error(p.body);
});

Deno.test("method labels and statuses", () => {
  eq(methodLabel({ card: { brand: "visa", last4: "4242" } }), "Visa 4242");
  eq(methodLabel({ type: "au_becs_debit", au_becs_debit: { last4: "1234" } }), "Bank account ••1234");
  eq(statusFromStripe({ status: "paid" }), "paid");
  eq(statusFromStripe({ status: "open", attempt_count: 1, paid: false }), "failed");
  eq(statusFromStripe({ status: "open", attempt_count: 0 }), "sent");
  eq(statusFromStripe({ status: "void" }), "void");
  eq(statusFromStripe({ status: "open", attempt_count: 1, paid: false, payment_intent: { status: "processing" } }), "sent");
});
