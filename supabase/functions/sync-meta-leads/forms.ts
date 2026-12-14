// Lead forms for Ads -> Forms in the CRM (Rocky, 14 Dec 2026: "form filtering to be made clear on the CRM who
// we are doing it for what results they are getting what form we are running for who"). Pure helpers, tested
// by forms_test.ts; client_check (index.ts) reads the forms and saves them in client_meta_forms (sql/178).

// Everything we ask Meta for about one form. If Meta refuses a field, the check asks again with FORM_FIELDS_MIN.
export const FORM_FIELDS = "id,name,status,created_time,leads_count,is_optimized_for_quality,questions";
export const FORM_FIELDS_MIN = "id,name,status,created_time,questions";

export type FormQuestion = { key: string; label: string | null; type: string; options: { key: string; value: string }[] };

// Meta's questions, kept small: key, label, type and the answer choices (multiple choice questions only have options).
export function formQuestions(qs: unknown): FormQuestion[] {
  return (Array.isArray(qs) ? qs : []).slice(0, 40).map((q: any) => ({
    key: String(q?.key ?? "").slice(0, 200),
    label: q?.label ? String(q.label).slice(0, 300) : null,
    type: String(q?.type ?? "").slice(0, 60),
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 30).map((o: any) => ({
      key: String(o?.key ?? "").slice(0, 200),
      value: String(o?.value ?? o?.key ?? "").slice(0, 200),
    })),
  }));
}

// One form's details as a client_meta_forms patch.
export function formDetailRow(f: any) {
  return {
    created_time: f?.created_time ? new Date(f.created_time).toISOString() : null,
    leads_count: f?.leads_count != null && Number.isFinite(Number(f.leads_count)) ? Number(f.leads_count) : null,
    higher_intent: f?.is_optimized_for_quality == null ? null : !!f.is_optimized_for_quality,
    questions: formQuestions(f?.questions),
  };
}

// A filter question: one with answer choices that isn't name / phone / email / address. Same rule as
// afIsFilterQ in app.js - keep them in step.
const CONTACT_TYPES = /^(FULL_NAME|FIRST_NAME|LAST_NAME|EMAIL|PHONE|WORK_EMAIL|WORK_PHONE_NUMBER|CITY|STATE|PROVINCE|ZIP|POST_CODE|STREET_ADDRESS|COUNTRY|DOB|GENDER|MARITIAL_STATUS|MARITAL_STATUS|RELATIONSHIP_STATUS|JOB_TITLE|COMPANY_NAME)$/;
export function isFilterQuestion(q: FormQuestion): boolean {
  return !CONTACT_TYPES.test(q.type) && q.options.length >= 2;
}
