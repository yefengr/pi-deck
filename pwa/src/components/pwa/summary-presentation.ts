import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import type { Messages } from "@/lib/i18n";

export type SummaryEvent = Extract<TimelineEvent, { kind: "provider_error" }>
  | (Extract<TimelineEvent, { payload: unknown }> & { kind: "compaction" | "branch_summary" });

export function isSummaryEvent(event: TimelineEvent): event is SummaryEvent {
  return event.kind === "compaction" || event.kind === "branch_summary" || event.kind === "provider_error";
}

/** 只读取正式正文，不把 details、内部标识或整个 payload 当成摘要。 */
export function summaryText(payload: unknown): string | null {
  const value = typeof payload === "string" ? payload
    : payload !== null && typeof payload === "object" && "summary" in payload ? payload.summary : null;
  return typeof value === "string" && value.trim() ? value : null;
}

export function summaryPresentation(event: SummaryEvent, t: Messages["summaryReader"]) {
  if (event.kind === "provider_error") {
    const { description, provider, model, retry_count } = event;
    const body = description?.trim() ? description : t.errorDetailsUnavailable;
    const diagnostics: string[] = [];
    if (provider) diagnostics.push(t.errorProvider(provider));
    if (model) diagnostics.push(t.errorModel(model));
    if (retry_count !== undefined) diagnostics.push(t.errorRetryCount(retry_count));
    const text = diagnostics.length ? `${body}\n\n${diagnostics.join("\n")}` : body;
    return { title: t.providerError, text, error: true };
  }
  return {
    title: event.kind === "compaction" ? t.compaction : t.branchSummary,
    text: summaryText(event.payload) ?? t.unavailable,
    error: false,
  };
}
