import { expect, test } from "vitest";
import { en } from "@/lib/i18n/messages/en";
import { zh } from "@/lib/i18n/messages/zh";
import { summaryPresentation, summaryText, type SummaryEvent } from "./summary-presentation";

const base = { event_id: "summary", session_id: "session", leaf_id: "leaf", timestamp: 0, truncated: false };

test("extracts only a nonempty summary string without changing its language or format", () => {
  const text = "\n## Keep this instruction\n\n  original text  \n";
  expect(summaryText(text)).toBe(text);
  expect(summaryText({ summary: text, details: { secret: "hidden" }, internal_id: "hidden" })).toBe(text);
  for (const payload of [null, undefined, 1, true, [], {}, { summary: 1 }, { summary: {} }, { summary: " \n" }, { details: "not a summary" }]) expect(summaryText(payload)).toBeNull();
});

test.each([en, zh])("missing bodies use short localized fallback, never whole JSON", dictionary => {
  for (const kind of ["compaction", "branch_summary"] as const) {
    const presentation = summaryPresentation({ ...base, kind, payload: { details: "INTERNAL_SECRET" } }, dictionary.summaryReader);
    expect(presentation.text).toBe(dictionary.summaryReader.unavailable);
    expect(presentation.text).not.toContain("INTERNAL_SECRET");
  }
});

const error = { ...base, group_id: "group", kind: "provider_error" } satisfies SummaryEvent;
const oldError = { ...error, message: "HTTP 429 Authorization: Bearer PRIVATE_TOKEN\nrequest body\nstack trace" };

test.each([en, zh])("provider errors never expose or infer information from arbitrary message", dictionary => {
  const presentation = summaryPresentation(oldError, dictionary.summaryReader);
  expect(presentation.text).toBe(dictionary.summaryReader.errorDetailsUnavailable);
  expect(presentation.text).not.toMatch(/429|PRIVATE_TOKEN|request body|stack trace/);
  expect(presentation.error).toBe(true);
});

test("provider error description keeps its original language and format, with no labels or blank line for missing fields", () => {
  const description = "服务器暂时不可用。  503 Service Unavailable";
  expect(summaryPresentation({ ...error, description }, en.summaryReader).text).toBe(description);
});

test.each([
  { dictionary: en, diagnostics: "Provider: example-provider\nModel: example-model\nRetry count: 2" },
  { dictionary: zh, diagnostics: "供应商：example-provider\n模型：example-model\n重试次数：2" },
])("provider error shows original text and localized diagnostics in order", ({ dictionary, diagnostics }) => {
  const description = "503 Service Unavailable";
  const event = { ...oldError, description, provider: "example-provider", model: "example-model", retry_count: 2 };
  expect(summaryPresentation(event, dictionary.summaryReader)).toEqual({
    title: dictionary.summaryReader.providerError,
    text: `${description}\n\n${diagnostics}`,
    error: true,
  });
});

test.each([
  { fields: { provider: "example-provider" }, diagnostic: "Provider: example-provider" },
  { fields: { model: "example-model" }, diagnostic: "Model: example-model" },
  { fields: { retry_count: 1 }, diagnostic: "Retry count: 1" },
])("provider error with no description still shows only its available diagnostic: $diagnostic", ({ fields, diagnostic }) => {
  expect(summaryPresentation({ ...error, ...fields }, en.summaryReader).text).toBe(`No error details can be safely displayed.\n\n${diagnostic}`);
});
