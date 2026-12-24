import { describe, expect, test } from "vitest";
import { createRef } from "react";
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE } from "@pi-deck/protocol/session";
import { renderToStaticMarkup } from "react-dom/server";
import type { TimelineEvent, TimelinePartial } from "@/lib/pi-deck/protocol-v2/schema";
import type { TimelinePending } from "@/lib/pwa/timeline-runtime";
import { MessageList } from "./message-list";
import { PwaUiProvider } from "./pwa-ui-provider";
import { ThinkingTextParser } from "@/lib/pwa/thinking-text-parser";
import { ThinkingProcessRow } from "./thinking-process-row";
import { setLanguagePreference } from "@/lib/i18n";

function renderList(items: Parameters<typeof MessageList>[0]["items"], overrides: Partial<Parameters<typeof MessageList>[0]> = {}): string {
  return renderToStaticMarkup(
    <PwaUiProvider>
      <MessageList
        items={items}
        hasEarlier
        listRef={createRef<HTMLDivElement>()}
        bottomSentinelRef={createRef<HTMLDivElement>()}
        onScroll={() => {}}
        {...overrides}
      />
    </PwaUiProvider>,
  );
}

function processHeads(html: string): string[] {
  return html.match(/<button class="pwa-process-head [^"]*"[^>]*>.*?<\/button>/gs) ?? [];
}

function renderRunningThinkingDetails(text: string): string {
  const entry = { kind: "thinking" as const, key: "thinking", groupId: "group-1", text, streaming: true };
  return renderToStaticMarkup(<PwaUiProvider><ThinkingProcessRow entry={entry} status="running" headingInHead onRead={() => {}} /></PwaUiProvider>);
}

const toolEvent: Extract<TimelineEvent, { kind: "tool" }> = {
  event_id: "event-1",
  session_id: "session-1",
  leaf_id: "history-1",
  timestamp: 0,
  group_id: "group-1",
  kind: "tool",
  tool_call_id: "tool-1",
  tool: "read",
  args: {},
  truncated: false,
  status: "complete",
  result: {},
};

const unknownPending: TimelinePending = {
  kind: "pending",
  id: "pending-1",
  clientRequestId: "request-1",
  requestId: "request-1",
  text: "Retry me",
  createdAt: 0,
  delivery: "unknown_delivery",
};

test("withdraw is limited to formal user rows in authorized live and resumable sessions", () => {
  const event: Extract<TimelineEvent, { kind: "user" }> = {
    kind: "user", event_id: "old-user", message_id: "old-user", session_id: "session-1", leaf_id: "history-1",
    timestamp: 0, group_id: "group-1", origin: "extension", status: "committed", delivery: "normal", blocks: [{ type: "text", text: "Original user message" }],
  };
  const items = [{ kind: "event" as const, event }, { kind: "event" as const, event: toolEvent }, unknownPending];
  const label = 'aria-label="Withdraw and edit"';
  const props = { onWithdrawMessage: () => {} };
  expect(renderList(items, props).split(label)).toHaveLength(2);
  expect(renderList(items, { ...props, isLive: false }).split(label)).toHaveLength(2);
  expect(renderList(items, { isLive: false, fileSourceCurrent: true })).not.toContain(label);
  expect(renderList(items, { isLive: false })).not.toContain(label);
  expect(renderList(items)).not.toContain(label);
});

test("shows the earlier-records state that matches loading, failure and connection", () => {
  const items = [{ kind: "event" as const, event: toolEvent }];
  expect(renderList(items, { loadingEarlier: true })).toContain("aria-busy=\"true\"");
  const failed = renderList(items, { loadEarlierFailed: true });
  expect(failed).not.toContain("Retry loading earlier records");
  expect(failed).not.toContain("pwa-earlier-button");
  const offline = renderList(items, { isLive: false });
  expect(offline).toContain("Connect to load earlier records");
  expect(offline).not.toContain("pwa-earlier-button");
  // 离线时失败重试无法生效，以连接说明为准。
  expect(renderList(items, { isLive: false, loadEarlierFailed: true })).toContain("Connect to load earlier records");
  // 只读历史的更早记录已在本地，不依赖连接。
  const local = renderList(items, { isLive: false, earlierLocal: true });
  expect(local).not.toContain("Connect to load earlier records");
  expect(local).not.toContain("Load more");
});

test("keeps check actions but no paging controls alongside a collapsed tool group", () => {
  const html = renderList([{ kind: "event", event: toolEvent }, unknownPending], { onRetryFailed: () => {}, onCheckStatus: () => {} });
  const earlierButton = html.match(/<button[^>]*class="[^"]*pwa-earlier-button[^"]*"[^>]*>/)?.[0] ?? "";
  const groupToggle = html.match(/<button[^>]*aria-label="Expand Used tools 1 time"[^>]*>/)?.[0] ?? "";
  const checkAction = html.match(/<button[^>]*aria-label="Check status"[^>]*>/)?.[0] ?? "";

  expect(earlierButton).toBe("");
  // 单条工具也成组，默认收起，组内工具行此时不挂载。
  expect(groupToggle).toMatch(/aria-expanded="false"/);
  expect(groupToggle).toMatch(/aria-controls=/);
  expect(html).not.toContain("View read tool details");
  expect(html).not.toContain("pwa-activity");
  // 未确认的投递只提供图标核对入口，不与重试共用文字按钮。
  expect(checkAction).toMatch(/pwa-icon-button/);
  expect(checkAction).toMatch(/pwa-delivery-action/);
  expect(html).toContain("Not confirmed");
});

test("renders a delivery status row only for abnormal pending states", () => {
  const normal = renderList([{ ...unknownPending, delivery: "pending" }]);
  expect(normal).not.toContain("pwa-delivery-status");
  const failed = renderList([{ ...unknownPending, delivery: "failed", deliveryFailure: { code: "queue_full", retryable: true } }], { onRetryFailed: () => {} });
  expect(failed).toContain("pwa-delivery-status");
  expect(failed).toContain("queue is full");
  expect(failed.match(/<button[^>]*aria-label="Retry send"[^>]*>/)?.[0] ?? "").toMatch(/pwa-icon-button/);
  const permanent = renderList([{ ...unknownPending, delivery: "failed", deliveryFailure: { code: "invalid_target", retryable: false } }], { onRetryFailed: () => {} });
  expect(permanent).toContain("The original target is no longer available");
  expect(permanent).not.toContain("Retry send");
  const unsupported = renderList([{ ...unknownPending, statusQueryUnsupported: true }], { onCheckStatus: () => {} });
  expect(unsupported).toContain("Update the Pi extension to check status");
  expect(unsupported).not.toContain("Check status");
});

test.each(["en", "zh"] as const)("invalid attachment delivery asks to select files again in %s", (language) => {
  setLanguagePreference(language);
  try {
    const failed: TimelinePending = { ...unknownPending, delivery: "failed", deliveryFailure: { code: "invalid_target", retryable: false },
      attachments: [{ attachment_id: "old-file", file_name: "retained.txt", mime_type: "text/plain", byte_length: 4, sha256: "a".repeat(64) }] };
    const html = renderList([failed], { onRetryFailed: () => {}, onCheckStatus: () => {} });
    expect(html).toContain(language === "en" ? "Select the files again before sending" : "请重新选择文件后发送");
    expect(html).toContain("Retry me");
    expect(html).toContain("retained.txt");
    expect(html).not.toMatch(/aria-label="(?:Retry send|Check status|重试发送|核对状态)"/);
    const textOnly = renderList([{ ...failed, attachments: undefined }]);
    expect(textOnly).toContain(language === "en" ? "The original target is no longer available" : "原目标已不可用");
    expect(textOnly).not.toContain(language === "en" ? "Select the files again" : "重新选择文件");
  } finally { setLanguagePreference("en"); }
});

test("disables status checks while querying and explains offline recovery", () => {
  const querying = renderList([{ ...unknownPending, statusQuery: { requestId: "query", requestedAt: 1 } }], { onCheckStatus: () => {} });
  const checkButton = [...querying.matchAll(/<button[^>]*>/g)].map((match) => match[0]).find((tag) => tag.includes('aria-label="Check status"'))!;
  expect(checkButton).toContain("disabled");
  const offline = renderList([unknownPending], { isLive: false, onCheckStatus: () => {} });
  expect(offline).toContain("Reconnect to check status");
  expect(offline).not.toContain('aria-label="Check status"');
});

test("keeps final answers visible while Thinking content stays in its Reader and skips empty assistant cards", () => {
  const base = { event_id: "answer", session_id: "s", leaf_id: "g", timestamp: 0, group_id: "group", kind: "assistant" as const, status: "complete" as const };
  const html = renderList([
    { kind: "event", event: { ...base, blocks: [{ type: "thinking", text: "Opening line\nprivate preview" }, { type: "text", text: "**Visible answer**" }] } },
    { kind: "event", event: { ...base, event_id: "empty", blocks: [] } },
  ]);
  // 已停止的历史过程组默认收起，组头只保留思考标题（此处为首行摘要），正文只经 Reader 阅读，不在时间线铺开。
  expect(html.match(/class="pwa-process-group /g)).toHaveLength(1);
  expect(html).toContain('aria-label="Expand Thinking"');
  expect(html).toContain('<span class="pwa-process-thinking-heading" title="Opening line">Opening line</span>');
  expect(html).not.toContain("private preview");
  expect(html).toContain("<strong>Visible answer</strong>");
  expect(html.match(/class="pwa-message assistant"/g)).toHaveLength(1);
});

test("keeps failed tool details out of the conversation with a visible error status", () => {
  const event: TimelineEvent = { ...toolEvent, status: "error", error: "Permission denied", args: { path: "file.txt" }, result: [{ type: "text", text: "Readable text" }] };
  const html = renderList([{ kind: "event", event }]);
  expect(html).toContain("Read 1 file · 1 failed");
  // 结束后状态槽已显示失败，右侧不再重复同一错误图标；数量保留在摘要中。
  expect(html).toContain("pwa-process-status-slot pwa-process-status-error");
  expect(html).not.toContain("pwa-process-alert");
  expect(html).not.toContain("Permission denied");
  expect(html).not.toContain("Readable text");
  expect(html).not.toContain("Tool input");
  expect(html).not.toContain("Tool output");
});

test("uses a Mantine cancel action only for cancelable queued messages", () => {
  const html = renderList([{
    ...unknownPending,
    delivery: "accepted",
    cancelable: true,
  }], { onCancelQueued: () => {} });
  const cancelAction = html.match(/<button[^>]*aria-label="Cancel queued message"[^>]*>/)?.[0] ?? "";

  expect(cancelAction).toMatch(/pwa-delivery-action/);
  expect(html).toContain(">Queued<");
});

test("summarizes running tools in the group header without mounting raw args", () => {
  // 分属不同轮次，各自成组；运行中的工具在折叠的组头显示自己的标题。
  const running = (tool: string, id: string, args: Exclude<Extract<TimelinePartial, { kind: "tool" }>, { representation: "summary" }>["args"]): TimelinePartial => ({
    protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: `group-${id}`, kind: "tool", partial_id: `tool:${id}`, tool_call_id: id, tool, args, status: "running",
  });
  const html = renderList([
    { kind: "partial", createdAt: 0, partial: running("read", "read-1", { path: "src/components/pwa/message-list.tsx" }) },
    { kind: "partial", createdAt: 0, partial: running("bash", "bash-1", { command: "pnpm   test" }) },
    { kind: "partial", createdAt: 0, partial: running("grep", "search-1", { pattern: "ToolCard", path: "src" }) },
  ], { running: true });

  const heads = processHeads(html);
  expect(heads).toHaveLength(3);
  for (const head of heads) {
    expect(head).toContain('aria-expanded="false"');
    expect(head).toMatch(/pwa-process-status-running[^>]*><svg[^>]*pwa-spin/);
  }
  expect(heads[0]).toContain("src/components/pwa/message-list.tsx");
  expect(heads[1]).toContain("pnpm   test");
  expect(heads[2]).toContain("ToolCard");
  expect(html).not.toContain("pwa-process-details");
  expect(html).not.toContain("&quot;path&quot;");
  expect(html).not.toContain("&quot;command&quot;");
});

test("keeps streaming Thinking in the collapsed header and exposes the Reader through the detail preview", () => {
  const text = "Inspecting the request.\nFull reasoning stays collapsed.";
  const partial: TimelinePartial = {
    protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1",
    group_id: "group-1", partial_id: "thinking", kind: "thinking", status: "delta", delta: text,
  };
  const html = renderList([{ kind: "partial", createdAt: 0, partial }], { running: true });

  const [head] = processHeads(html);
  expect(head).toContain('aria-expanded="false"');
  expect(head).toMatch(/pwa-process-status-running[^>]*><svg[^>]*lucide-lightbulb/);
  expect(head).toContain('<span class="pwa-process-thinking-heading" title="Inspecting the request.">Inspecting the request.</span>');
  expect(html).not.toContain("pwa-process-details");
  expect(html).not.toContain("Full reasoning stays collapsed.");
  expect(html).not.toContain("pwa-tool-code");
  // 展开后的明细只显示对读屏隐藏的尾部预览；预览按钮是全文阅读入口，不是另一层折叠。
  const details = renderRunningThinkingDetails(text);
  const tail = details.indexOf('<span class="pwa-thinking-tail" aria-hidden="true">');
  expect(tail).toBeGreaterThan(-1);
  expect(details.indexOf("Full reasoning stays collapsed.")).toBeGreaterThan(tail);
  const row = details.match(/<button class="pwa-thinking-process-row-action"[^>]*>/)?.[0] ?? "";
  expect(row).toContain('aria-label="Read thinking"');
  expect(row).toContain('aria-haspopup="dialog"');
  expect(row).not.toContain("aria-expanded=");
});

test("does not render run_end markers as timeline rows", () => {
  const runEnd: TimelineEvent = { event_id: "run-end-1", session_id: "session-1", leaf_id: "history-1", timestamp: 1, group_id: "group-1", kind: "run_end", status: "complete" };
  const html = renderList([{ kind: "event", event: toolEvent }, { kind: "event", event: runEnd }]);
  expect(html).not.toContain("run_end");
  expect(html).not.toContain("System");
  expect(renderList([{ kind: "event", event: runEnd }], { hasEarlier: false })).toContain("Start a new session");
  expect(renderList([{ kind: "event", event: runEnd }], { hasEarlier: true })).not.toContain("Start a new session");
});

const customEvent: TimelineEvent = { event_id: "custom-1", session_id: "session-1", leaf_id: "history-1", timestamp: 1, kind: "custom", payload: { notice: true }, truncated: false };

test("hides extension custom events without rendering their raw payload", () => {
  const html = renderList([{ kind: "event", event: toolEvent }, { kind: "event", event: customEvent }]);
  expect(html).toContain("Used tools 1 time");
  expect(html).not.toContain("notice");
  expect(html).not.toContain("System");
});

test("falls back to the empty state when a list only holds hidden custom events", () => {
  const html = renderList([{ kind: "event", event: customEvent }], { hasEarlier: false });
  expect(html).toContain("Start a new session");
  expect(html).not.toContain("notice");
  expect(html).not.toContain("System");
});

test("keeps compaction and branch summaries visible alongside hidden custom events", () => {
  const compaction: TimelineEvent = { event_id: "compaction-1", session_id: "session-1", leaf_id: "history-1", timestamp: 2, kind: "compaction", payload: "Compacted history", truncated: false };
  const branch: TimelineEvent = { event_id: "branch-1", session_id: "session-1", leaf_id: "history-1", timestamp: 3, kind: "branch_summary", payload: "Branch summary", truncated: false };
  const html = renderList([{ kind: "event", event: compaction }, { kind: "event", event: branch }, { kind: "event", event: customEvent }]);
  expect(html).toContain(">Context compacted<");
  expect(html).toContain("Branch summary created · View summary");
  expect(html).not.toContain("Compacted history");
  expect(html).not.toContain("notice");
});

test("summary and provider-error rows expose only safe reader entries", () => {
  const base = { event_id: "summary", session_id: "session", leaf_id: "leaf", timestamp: 1 };
  const error = { ...base, event_id: "error", kind: "provider_error", group_id: "group", description: "503 Service Unavailable" } satisfies TimelineEvent;
  const oldError = { ...error, message: "PRIVATE_TOKEN HTTP 429 <script>request body</script>" };
  const html = renderList([
    { kind: "event", event: { ...base, kind: "compaction", payload: { summary: "ORIGINAL_BODY", details: "INTERNAL_DETAILS" }, truncated: false } },
    { kind: "event", event: oldError },
  ]);
  expect(html).toContain(">Context compacted<");
  expect(html).toContain("Model service error");
  expect(html).toContain('aria-haspopup="dialog"');
  expect(html).not.toMatch(/ORIGINAL_BODY|INTERNAL_DETAILS|PRIVATE_TOKEN|429|request body|503 Service Unavailable/);
});

describe("attachment history presentation", () => {
  const attachment = { attachment_id: "file", file_name: "notes.txt", mime_type: "text/plain", byte_length: 1024, sha256: "a".repeat(64) };
  const user: Extract<TimelineEvent, { kind: "user" }> = { event_id: "message", message_id: "message", group_id: "group", session_id: "session-1", leaf_id: "user-leaf", timestamp: 2, kind: "user", blocks: [{ type: "text", text: "Server fallback notes.txt" }], sender_ref: "owner", origin: "pwa", delivery: "normal", status: "committed" };
  const metadata: TimelineEvent = { ...customEvent, event_id: "metadata", leaf_id: "metadata-leaf", payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: { version: 1, client_request_id: "request", sender_ref: "owner", text: "Original text", attachments: [attachment] } } };
  const binding: TimelineEvent = { ...customEvent, event_id: "binding", leaf_id: "binding-leaf", payload: { custom_type: ATTACHMENT_MESSAGE_TYPE, data: { version: 1, client_request_id: "request", sender_ref: "owner", message_id: "message" } } };
  const items = (...events: TimelineEvent[]) => events.map(event => ({ kind: "event" as const, event }));

  test("uses metadata before custom filtering and across ordinary leaf changes", () => {
    const html = renderList(items(metadata, binding, user), { isLive: false });
    expect(html).toContain("Original text");
    expect(html).toContain("notes.txt");
    expect(html).toContain("pwa-attachment-card");
    expect(html).not.toContain("Server fallback");
    expect(html).not.toContain(ATTACHMENT_METADATA_TYPE);
    expect(html).not.toContain("pwa-attachment-actions button");
    expect(html).not.toContain('aria-label="Remove');
  });

  test("falls back until metadata arrives and never borrows another session or sender", () => {
    expect(renderList(items(binding, user))).toContain("Server fallback");
    expect(renderList(items({ ...metadata, session_id: "other" }, binding, user))).toContain("Server fallback");
    expect(renderList(items(metadata, binding, { ...user, sender_ref: "other" }))).toContain("Server fallback");
  });

  test("renders attachment-only pending and preserves old image blocks", () => {
    const html = renderList([{ ...unknownPending, text: "", attachments: [attachment] }]);
    expect(html).toContain("notes.txt");
    expect(html).toContain("Not confirmed");
    const legacy = renderList(items({ ...user, blocks: [{ type: "image", mime_type: "image/png", data: "YQ==", byte_length: 1 }] }));
    expect(legacy).toContain("data:image/png;base64,YQ==");
    expect(legacy).not.toContain("pwa-attachment-cards");
  });
});

describe("turn presentation", () => {
  const scope = { session_id: "session-1", leaf_id: "history-1" };
  const user = (id: string, group: string, timestamp: number): TimelineEvent => ({ ...scope, event_id: id, message_id: id, group_id: group, timestamp, kind: "user", blocks: [{ type: "text", text: `Question ${id}` }], origin: "pwa", sender_ref: "me", delivery: "normal", status: "committed" });
  const answer = (id: string, group: string, timestamp: number): TimelineEvent => ({ ...scope, event_id: id, group_id: group, timestamp, kind: "assistant", blocks: [{ type: "text", text: `Answer ${id}` }], status: "complete" });
  const runEnd = (id: string, group: string, timestamp: number, status: "complete" | "interrupted" | "error" = "complete"): TimelineEvent => ({ ...scope, event_id: id, group_id: group, timestamp, kind: "run_end", status });
  const events = (...values: TimelineEvent[]) => values.map((event) => ({ kind: "event" as const, event }));

  test("a turn split by a mid-run compaction shows its completion time once, after its last content", () => {
    // 上下文超长时同一轮中途压缩再续跑；压缩摘要不带轮次，不能把这一轮切成两段各显示一次。
    const compaction: TimelineEvent = { ...scope, event_id: "c1", timestamp: 3, kind: "compaction", payload: "Summary", truncated: false };
    const html = renderList(events(user("u1", "g1", 1), answer("a1", "g1", 2), compaction, answer("b1", "g1", 4), runEnd("r1", "g1", 5, "error"),
      user("u2", "g2", 6), answer("a2", "g2", 7), runEnd("r2", "g2", 8)), { hasEarlier: false });
    expect(html.match(/data-viewport-completion=/g)).toHaveLength(2);
    const first = html.indexOf('data-viewport-completion="g1"');
    expect(first).toBeGreaterThan(html.indexOf("Answer b1"));
    expect(first).toBeLessThan(html.indexOf("Question u2"));
  });

  test("shows the completion time once at the end of a finished turn without visible sender labels", () => {
    const finished = Date.UTC(2026, 0, 1, 9, 30);
    const html = renderList(events(user("u1", "g1", finished - 5000), answer("a1", "g1", finished - 1000), runEnd("r1", "g1", finished)), { hasEarlier: false });
    expect(html.match(/data-viewport-completion=/g)).toHaveLength(1);
    expect(html).toMatch(/data-viewport-completion="g1"[^>]*>.*?<time[^>]*dateTime="2026-01-01T09:30:00.000Z"/);
    expect(html).toMatch(/<span class="pwa-sr-only">You:<\/span>/);
    expect(html).toMatch(/<span class="pwa-sr-only">Pi:<\/span>/);
    expect(html).not.toMatch(/>Agent</);
    expect(html).not.toMatch(/pwa-message-label/);
  });

  test("marks interrupted turns and waits for run_end while Pi is still running", () => {
    const interrupted = renderList(events(user("u1", "g1", 1), answer("a1", "g1", 2), runEnd("r1", "g1", 3, "interrupted")), { hasEarlier: false });
    expect(interrupted).toContain("· Interrupted");
    const running = renderList(events(user("u1", "g1", 1), answer("a1", "g1", 2)), { hasEarlier: false, running: true });
    expect(running).not.toContain("pwa-turn-meta");
    const idle = renderList(events(user("u1", "g1", 1), answer("a1", "g1", 2)), { hasEarlier: false, running: false });
    expect(idle).not.toContain("pwa-turn-meta");
  });

  test.each([
    { label: "idle", running: false, active: false },
    { label: "history", running: true, isLive: false, active: false },
    { label: "later formal run", running: true, later: "formal", active: false },
    // 后续轮的 partial 只是残留，本轮仍在运行，过程组也仍默认收起。
    { label: "later partial run", running: true, later: "partial", active: true },
  ])("groups tools but does not finish the turn without run_end ($label)", ({ running, isLive, later, active }) => {
    const items: Parameters<typeof MessageList>[0]["items"] = events(
      user("u1", "group-1", 1), toolEvent,
      { ...toolEvent, event_id: "tool-2", tool_call_id: "tool-2", timestamp: 2 },
    );
    if (later === "formal") items.push(...events(user("u2", "g2", 3)));
    if (later === "partial") items.push({ kind: "partial", createdAt: 3, partial: {
      protocol_version: 2, type: "timeline_partial", ...scope, group_id: "g2", partial_id: "later:assistant:0", kind: "assistant", status: "delta", delta: "Next run",
    } });
    const html = renderList(items, { hasEarlier: false, running, isLive });
    expect(html).not.toContain("pwa-turn-meta");
    const heads = processHeads(html);
    expect(heads).toHaveLength(1);
    expect(heads[0]).toContain('aria-expanded="false"');
    expect(heads[0]).toContain('aria-label="Expand Used tools 2 times"');
    expect(html).not.toContain("pwa-process-details");
    expect(/<article class="pwa-process-group [^>]*data-viewport-live="true"/.test(html)).toBe(active);
  });

  test("the turn activity slot stays at the end after local notices and process groups never host Working", () => {
    const live = { hasEarlier: false, running: true };
    const tool = { ...toolEvent, group_id: "g1", event_seq: 2 };
    const items = events({ ...user("u1", "g1", 1), event_seq: 1 }, tool);
    const plain = renderList(items, live);
    expect(plain).not.toContain("pwa-process-working");
    expect(plain.indexOf("pwa-turn-activity")).toBeGreaterThan(plain.indexOf("pwa-process-group"));
    const bounded = renderList(items, { ...live, notices: [{ id: "n1", sessionId: "session-1", afterSeq: 2, kind: "failed" }] });
    expect(bounded.indexOf("pwa-compaction-notice")).toBeLessThan(bounded.indexOf("pwa-turn-activity"));
  });

  test("keeps the activity slot for the running turn and leaves Working to the idle timer", () => {
    const live = { hasEarlier: false, running: true };
    const slot = (html: string) => html.includes("pwa-turn-activity");
    // 首帧不显示 Working：只有界面连续没有可见动作才由空闲计时显示。
    const first = renderList(events(user("u1", "g1", 1)), live);
    expect(slot(first)).toBe(true);
    expect(first).not.toContain('data-working="true"');
    expect(first).toContain('class="pwa-turn-activity-working" aria-hidden="true">');
    expect(first).toContain('<span class="pwa-working-icon" aria-hidden="true"><svg');
    expect(first).toContain("pwa-spin");
    // Working 改用槽内旋转图标，不再渲染会话行的静态实心点。
    expect(first).not.toContain("pwa-running-indicator");
    // 正文、思考、工具与已完成摘要期间活动区都保持，高度不随具体活动变化。
    expect(slot(renderList([...events(user("u1", "g1", 1)), { kind: "event", event: { ...toolEvent, group_id: "g1" } }], live))).toBe(true);
    expect(slot(renderList(events(user("u1", "g1", 1), answer("a1", "g1", 2)), live))).toBe(true);
    const streaming: TimelinePartial = { protocol_version: 2, type: "timeline_partial", ...scope, group_id: "g1", partial_id: "g1:assistant:0", kind: "assistant", status: "delta", delta: "Partial" };
    expect(slot(renderList([...events(user("u1", "g1", 1)), { kind: "partial", createdAt: 2, partial: streaming }], live))).toBe(true);
    const thinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", ...scope, group_id: "g1", partial_id: "g1:thinking:0", kind: "thinking", status: "delta", delta: "Reasoning" };
    expect(slot(renderList([...events(user("u1", "g1", 1)), { kind: "partial", createdAt: 2, partial: thinking }], live))).toBe(true);
    const tool: TimelinePartial = { protocol_version: 2, type: "timeline_partial", ...scope, group_id: "g1", partial_id: "tool:t1", kind: "tool", tool_call_id: "t1", tool: "bash", args: { command: "pnpm test" }, status: "running" };
    const mixed = renderList([...events(user("u1", "g1", 1), { ...toolEvent, group_id: "g1" }), { kind: "partial", createdAt: 2, partial: tool }], live);
    const [head] = processHeads(mixed);
    expect(head).toContain('aria-expanded="false"');
    expect(head).toMatch(/pwa-process-status-running[^>]*><svg[^>]*pwa-spin/);
    expect(head).toContain("pnpm test");
    expect(mixed).not.toContain('data-working="true"');
    expect(slot(mixed)).toBe(true);
    // 旧轮残留不影响新轮；本轮结束呈现、Pi 空闲或断线时收起。
    const residuals = [{ kind: "partial" as const, createdAt: 2, partial: thinking }, { kind: "partial" as const, createdAt: 2, partial: tool }];
    expect(slot(renderList([...events(user("u1", "g1", 1), user("u2", "g2", 3)), ...residuals], live))).toBe(true);
    expect(slot(renderList([...events(user("u1", "g1", 1), runEnd("r1", "g1", 2), user("u2", "g2", 3)), ...residuals], live))).toBe(true);
    expect(slot(renderList([...events(user("u1", "g1", 1), runEnd("r1", "g1", 3)), ...residuals], live))).toBe(false);
    expect(slot(renderList(events(user("u1", "g1", 1), answer("a1", "g1", 2), runEnd("r1", "g1", 3)), live))).toBe(false);
    expect(slot(renderList(events(user("u1", "g1", 1)), { hasEarlier: false, running: false }))).toBe(false);
    expect(slot(renderList(events(user("u1", "g1", 1)), { hasEarlier: false, running: true, isLive: false }))).toBe(false);
  });

  test("a tool still being generated shows as preparing and counts as in progress", () => {
    const live = { hasEarlier: false, running: true };
    const preparing: TimelinePartial = { protocol_version: 2, type: "timeline_partial", ...scope, group_id: "g1", partial_id: "tool:t1", kind: "tool", tool_call_id: "t1", tool: "bash", args: { command: "pnpm" }, status: "preparing" };
    const html = renderList([...events(user("u1", "g1", 1)), { kind: "partial", createdAt: 2, partial: preparing }], live);
    const [head] = processHeads(html);
    expect(head).toContain('aria-expanded="false"');
    expect(head).toMatch(/pwa-process-status-running pwa-process-status-preparing[^>]*><svg[^>]*pwa-spin/);
    expect(head).toContain(">pnpm<");
    expect(html).toContain('data-viewport-live="true"');
  });
});

// 运行中的开头摘要在组头；有原文时，明细单行尾部即可作为阅读入口。
test.each([
  { text: "**First step**\nBody.\n**Latest step**\n**Unfinished", title: "First step", preview: true },
  { text: "\n \t\n  检查   工具\t分组  \nHidden body", title: "检查 工具 分组", preview: true },
  { text: "**Unfinished heading", title: "Unfinished heading", preview: true },
  { text: "**Just one line**", title: "Just one line", preview: true },
  { text: "", title: "Thinking…", preview: false },
  { text: "\n \t\n", title: "Thinking…", preview: false },
])("renders the live thinking summary or running fallback in SSR ($title)", ({ text, title, preview }) => {
  const partial: TimelinePartial = {
    protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1",
    group_id: "group-1", partial_id: "thinking", kind: "thinking", status: "delta", delta: text,
  };
  const html = renderList([{ kind: "partial", createdAt: 0, partial }], { running: true });
  const [head] = processHeads(html);
  expect(head).toContain('aria-expanded="false"');
  expect(head).toContain(`<span class="pwa-process-thinking-heading" title="${title}">${title}</span>`);
  expect(html).not.toContain("pwa-process-details");
  const details = renderRunningThinkingDetails(text);
  expect(details).toContain("data-heading-in-head");
  expect(details.includes('aria-haspopup="dialog"')).toBe(preview);
  expect(details.includes('aria-label="Read thinking"')).toBe(preview);
  expect(details).not.toContain("pwa-thinking-process-row-static");
});

test.each([
  { name: "empty", text: "", visible: false },
  { name: "whitespace", text: " \t\n", visible: false },
  { name: "nonempty", text: "Completed reasoning without a heading.", visible: true },
])("renders static historical traces without changing readable thinking ($name)", ({ text, visible }) => {
  const event: TimelineEvent = {
    event_id: "historical-thinking", session_id: "session-1", leaf_id: "history-1",
    timestamp: 1, group_id: "group-1", kind: "assistant", status: "complete",
    blocks: [{ type: "thinking", text }, { type: "text", text: "Visible answer." }],
  };
  const html = renderList([{ kind: "event", event }], { isLive: false, running: false });
  expect(html).toContain("Visible answer.");
  // 空痕迹只是静态「Thinking」行；有正文的历史思考是收起的过程组，组头保留其标题，正文经 Reader 打开。
  expect(html).toContain(visible ? `>${text}<` : ">Thinking<");
  expect(html.includes('title="Thinking"')).toBe(visible);
  expect(html.includes("pwa-process-head-static")).toBe(!visible);
  expect(html.includes('aria-expanded="false"')).toBe(visible);
  expect(html).not.toContain("Thinking…");
  expect(html).not.toContain("pwa-spin");
});

test("formal thinking retains the opening summary and a fixed neutral slot without a live status", () => {
  const entry = { kind: "thinking" as const, key: "historical-thinking", groupId: "group-1", text: "**First**\nBody\n**Latest**\n**Unfinished", streaming: false };
  const html = renderToStaticMarkup(<PwaUiProvider><ThinkingProcessRow entry={entry} status="neutral" onRead={() => {}} /></PwaUiProvider>);
  expect(html).toContain('title="First"');
  expect(html).toContain("pwa-process-status-slot pwa-process-status-neutral");
  expect(html).not.toContain("pwa-spin");
  expect(html).not.toContain('role="status"');
  expect(html).not.toContain('title="Latest"');
});

test("retains empty-only historical thinking without losing a trailing gap", () => {
  const first: TimelineEvent = {
    event_id: "first-empty", session_id: "session-1", leaf_id: "history-1", timestamp: 1,
    group_id: "group-1", kind: "assistant", status: "complete", blocks: [{ type: "thinking", text: "" }],
  };
  const duplicate = { ...first, event_id: "duplicate-empty", timestamp: 2 };
  const html = renderList([{ kind: "event", event: first }, { kind: "event", event: duplicate }], {
    isLive: false, running: false, gapBefore: new Set(["duplicate-empty"]),
  });
  expect(html.match(/>Thinking</g)).toHaveLength(1);
  expect(html).not.toContain("Expand thinking");
  expect(html).not.toContain("No records to display.");
  const gap = "Some records in between";
  expect(html.includes(gap)).toBe(true);
  expect(html.indexOf(">Thinking<")).toBeLessThan(html.indexOf(gap));
});

describe("thinking summary", () => {
  const summarize = (text: string, streaming = false) => new ThinkingTextParser().read(text, undefined, streaming);
  test("does not touch the remaining body after finding the first line", () => {
    const parser = new ThinkingTextParser();
    const prefix = "\n \t\n First\t line \n";
    expect(parser.read(prefix + "Unused reasoning.\n".repeat(10_000))).toBe("First line");
    expect(parser.scannedCharacters).toBe(prefix.length);
  });
  test("uses the first nonempty line and normalizes its inline whitespace", () => {
    expect(summarize("\n \t\n  Inspecting\t  the request.  \nLater line")).toBe("Inspecting the request.");
    expect(summarize("\r\n  检查　 工具分组 \r\n模型原文")).toBe("检查 工具分组");
  });
  test("has no summary before text arrives", () => {
    expect(summarize("")).toBeUndefined();
    expect(summarize(" \n\t\r\n")).toBeUndefined();
  });
  test("takes the opening line both once finished and while streaming", () => {
    const text = "**First step**\nSome reasoning.\n\n**Second step**\nMore reasoning.";
    expect(summarize(text)).toBe("First step");
    expect(summarize(text, true)).toBe("First step");
  });
  test("cleans formatting without waiting for balanced Markdown or hiding plain reasoning", () => {
    expect(summarize("An inline **bold** word.")).toBe("An inline bold word.");
    expect(summarize("**Unfinished heading", true)).toBe("Unfinished heading");
    expect(summarize("Plain reasoning: width * 2.", true)).toBe("Plain reasoning: width * 2.");
  });
  test("keeps the model's original language", () => {
    expect(summarize("**检查工具分组规则**\n正文")).toBe("检查工具分组规则");
  });
});
