import { assertEquals } from "jsr:@std/assert@1";
import { formDetailRow, formQuestions, isFilterQuestion } from "./forms.ts";

Deno.test("form questions are kept small and filter questions are the multiple choice ones", () => {
  const qs = formQuestions([
    { key: "full_name", label: "Full name", type: "FULL_NAME" },
    { key: "phone_number", label: "Phone", type: "PHONE" },
    { key: "what_is_your_budget?", label: "What is your budget?", type: "CUSTOM", options: [{ key: "under_5k", value: "Under $5k" }, { key: "5k_15k", value: "$5k - $15k" }, { key: "15k+", value: "$15k+" }] },
    { key: "when?", label: "When do you want it done?", type: "CUSTOM", options: [{ key: "asap", value: "ASAP" }, { key: "later", value: "In 3+ months" }] },
    { key: "anything_else", label: "Anything else?", type: "CUSTOM" },
    { key: "pick_one", type: "CUSTOM", options: [{ key: "only" }] },
  ]);
  assertEquals(qs.length, 6);
  assertEquals(qs[2].options[0], { key: "under_5k", value: "Under $5k" });
  assertEquals(qs[5].options[0].value, "only"); // no value -> its key
  assertEquals(qs.map(isFilterQuestion), [false, false, true, true, false, false]);
  assertEquals(formQuestions(null), []);
});

Deno.test("a form's details as a row", () => {
  const r = formDetailRow({ created_time: "2026-11-02T03:04:05+0000", leads_count: "41", is_optimized_for_quality: true, questions: [] });
  assertEquals(r.created_time, "2026-11-02T03:04:05.000Z");
  assertEquals(r.leads_count, 41);
  assertEquals(r.higher_intent, true);
  assertEquals(formDetailRow({}).higher_intent, null);
  assertEquals(formDetailRow({}).leads_count, null);
});
