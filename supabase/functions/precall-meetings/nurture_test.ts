import { dueAt, hasBlanks, nzAt, render, shouldSend, Step } from "./nurture.ts";

const eq = (a: unknown, b: unknown, msg = "") => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const iso = (day: string, time: string) => new Date(nzAt(day, time)).toISOString();
// Booked Monday 7 Dec 2026 10am NZ for Thursday 10 Dec 2:30pm.
const meeting = (over: any = {}) => ({ starts_at: iso("2026-12-10", "14:30"), booked_at: iso("2026-12-07", "10:00"), status: "scheduled", closer: "max", first_name: "Sam Smith", business_name: "Sam's Concrete", meet_link: "https://meet.google.com/abc", confirmation_status: "unconfirmed", ...over });
const step = (over: Partial<Step>): Step => ({ key: "x", channel: "sms", timing: "booked", body: "", ...over });

Deno.test("day-before text lands at 4pm the day before", () => {
  eq(dueAt(step({ timing: "before_meeting_day", days: 1, at_time: "16:00", min_before: 120 }), meeting()), nzAt("2026-12-09", "16:00"));
});
Deno.test("nothing that would go before they booked, or straight after", () => {
  const m = meeting({ booked_at: iso("2026-12-09", "15:00") });
  eq(dueAt(step({ timing: "before_meeting_day", days: 2, at_time: "13:00" }), m), null, "before booking");
  eq(dueAt(step({ timing: "before_meeting_day", days: 1, at_time: "16:00" }), m), null, "an hour after booking");
});
Deno.test("morning-of only for meetings far enough after it", () => {
  const s = step({ timing: "before_meeting_day", days: 0, at_time: "08:30", min_before: 150 });
  eq(dueAt(s, meeting()), nzAt("2026-12-10", "08:30"), "2:30pm meeting");
  eq(dueAt(s, meeting({ starts_at: iso("2026-12-10", "10:00") })), null, "10am meeting");
});
Deno.test("a reschedule starts the messages from the new booking time", () => {
  const m = meeting({ tasks_from: iso("2026-12-09", "11:00") });
  eq(dueAt(step({ timing: "after_booking_day", days: 1, at_time: "09:00", min_before: 180 }), m), nzAt("2026-12-10", "09:00"));
});
Deno.test("no-show and one-hour texts follow what happened", () => {
  const s = step({ timing: "noshow", minutes: 10 });
  eq(dueAt(s, meeting()), null);
  const at = iso("2026-12-10", "14:50");
  eq(dueAt(s, meeting({ outcome: "noshow", outcome_at: at, status: "completed" })), Date.parse(at) + 600e3);
  eq(shouldSend(s, meeting({ outcome: "noshow", outcome_at: at, status: "completed" }), Date.parse(at) + 700e3).ok, true);
});
Deno.test("shouldSend: confirmed rules, missed, quiet hours, cancelled", () => {
  const s = step({ timing: "before_meeting_day", days: 1, at_time: "16:00", only_if: "unconfirmed", min_before: 120 });
  const due = nzAt("2026-12-09", "16:00");
  eq(shouldSend(s, meeting(), due + 60e3).ok, true);
  eq(shouldSend(s, meeting({ confirmation_status: "confirmed" }), due + 60e3).why, "confirmed");
  eq(shouldSend(s, meeting(), due + 2 * 3600e3).why, "missed");
  eq(shouldSend(s, meeting({ status: "cancelled" }), due + 60e3).why, "meeting_over");
  const late = step({ timing: "before_meeting_min", minutes: 10, min_before: 5 });
  eq(shouldSend(late, meeting({ starts_at: iso("2026-12-10", "06:30") }), nzAt("2026-12-10", "06:21")).why, "quiet_hours");
});
Deno.test("render fills the blanks, and {day} counts from the send", () => {
  const m = meeting();
  eq(render("Hi {first_name}, {closer} here. See you {day} at {time} ({date}). {business} {meet_link} {nope}", m, nzAt("2026-12-09", "16:00")),
    "Hi Sam, Maximus here. See you tomorrow at 2:30pm (Thursday 10 December). Sam's Concrete https://meet.google.com/abc {nope}");
  eq(render("{day}", m, nzAt("2026-12-07", "16:00")), "on Thursday");
  eq(render("{day} {first_name} {business}", { ...m, first_name: "", business_name: "" }, nzAt("2026-12-10", "08:30")), "today there your business");
});
Deno.test("blanks to fill in are spotted, buttons aren't", () => {
  eq(hasBlanks("[Join the call]({meet_link})"), false);
  eq(hasBlanks("Where they were: [one or two lines]"), true);
});
