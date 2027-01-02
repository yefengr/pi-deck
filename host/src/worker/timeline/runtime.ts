import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { MessageUpdateEvent, SessionManager, ToolExecutionEndEvent, ToolExecutionStartEvent, ToolExecutionUpdateEvent } from "@earendil-works/pi-coding-agent";
import { TimelineEventSchema, type JsonValue, type TimelineEvent, type TimelinePartial } from "@pi-air/protocol/session";
import { attachmentDisplayBlocks, attachmentUnavailableBlocks, hasNativeAttachmentContent } from "./attachment_content.js";
import { collectBranchAttachments } from "./attachment-branch.js";
import type { AttachmentMetadata } from "@pi-air/protocol/session";
import { partialDeltaChunks } from "./partial_delta.js";
import { providerErrorDetails } from "./provider-error.js";
import { TimelinePublications } from "./publication.js";
import { isRunEndMarker, runEndEvent, runEndMarker, runEndStatus } from "./run_end.js";
import { sequenceTimelineProjections, type TimelineProjection } from "./sequence.js";
import { projectUserContent } from "./skill-display.js";
import { SteerCorrelations } from "./steer_correlations.js";
import { recoverToolCalls, ToolLifecycleTracker, toolPartial, toolTimelineEvent, type ToolCallDetails } from "./tool_lifecycle.js";
import { systemTimelineEvent } from "./system_event.js";
import { preparingCall, ToolPreparation, type PreparingCall } from "./tool_preparation.js";
import { collectPublications, type SessionEntryParser } from "../files/publications.js";
import type { ToolRef } from "@pi-air/protocol/session";
import { previewContent, toolDetailStore } from "./tool_detail_store.js";
import { sessionToolDetails, type DetailResult } from "./tool_detail_source.js";
import { toolDetailResult } from "./tool_detail_result.js";

import { MarkerSchemaV2, scanTargetAfterMarker, TIMELINE_MARKER_NAME, type MarkerV2 } from "./marker.js";

export const TIMELINE_MARKER = TIMELINE_MARKER_NAME;

type MessageRole = "user" | "assistant" | "toolResult";

type MessageRecord = {
  role: MessageRole;
  content?: unknown;
  timestamp?: number;
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  args?: unknown;
  api?: string;
  provider?: string;
  model?: string;
};

export type Correlation = {
  /** 内部投递令牌只在内存回调链中流转，不写入 marker 或协议帧。 */
  deliveryToken?: string;
  /** 仅用于与 SDK 展开结果核对；不以目录或斜杠文本推断历史来源。 */
  skillInvocation?: string;
  clientRequestId?: string;
  channelId?: string;
  requestId?: string;
  origin: "pwa" | "extension" | "unknown";
  delivery: "normal" | "queued" | "unknown";
  senderRef?: string;
};

type MessageMarker = MarkerV2 & { event_id: string; group_id: string };

function isMessageMarker(marker: MarkerV2): marker is MarkerV2 & { group_id: string } {
  return marker.kind === "user" || marker.kind === "assistant" || marker.kind === "tool" || marker.kind === "provider_error";
}

type PendingMessage = {
  message: object;
  role: MessageRole;
  marker: MessageMarker;
  correlation: Correlation;
  identity: string | null;
};

type SessionEntry = ReturnType<SessionManager["getBranch"]>[number];
type MessageEntry = Extract<SessionEntry, { type: "message" }>;

export type TimelineUserTarget = {
  nativeId: string;
  parentId: string | null;
  hasInlineImages: boolean;
  attachment?: AttachmentMetadata;
  senderRef?: string;
};

export type TimelineStarted = {
  eventId: string;
  groupId: string;
  role: MessageRole;
  correlation: Correlation;
  blocks: JsonValue[];
};

export type TimelineRuntimeOptions = {
  onStarted?: (started: TimelineStarted) => void;
  prepareStarted?: (started: TimelineStarted, manager: SessionManager, runtime: TimelineRuntime) => TimelineStarted;
  onPublished?: (event: TimelineEvent, correlation: Correlation) => void;
  onRunEndPending?: (groupId: string, markerId: string) => void;
  onDiscarded?: (markerId: string) => void;
  onPartial?: (partial: TimelinePartial, correlation: Correlation) => void;
};

export class TimelineRuntime {
  private readonly correlations = new AsyncLocalStorage<Correlation>();
  private readonly messageCorrelations = new WeakMap<object, Correlation>();
  private readonly explicitSteers = new WeakMap<object, Correlation>();
  private readonly steers = new SteerCorrelations();
  /** 已有用户消息开始的 ALS 关联；之后同一 ALS 下开始的用户消息来自本轮插入或终端输入。 */
  private readonly startedUserCorrelations = new WeakSet<Correlation>();
  private readonly pending = new WeakMap<object, PendingMessage>();
  private readonly pendingByRole: Record<MessageRole, PendingMessage[]> = {
    user: [],
    assistant: [],
    toolResult: [],
  };
  private readonly publications: TimelinePublications;
  private readonly toolAssociations = new ToolLifecycleTracker<Correlation>(() => this.sessionCwd());
  private readonly toolPreparation = new ToolPreparation(call => this.publishPreparing(call));
  private readonly preparingContext = new Map<string, { groupId: string; correlation: Correlation; callEntryId: string }>();
  private readonly detailPrefix = `${randomUUID()}:`;
  private readonly toolPartialWatermarks = new WeakMap<object, { leafId: string | null; status: TimelinePartial["status"] }>();
  private sessionManager: SessionManager | null = null;
  private epoch = 0;
  private activeGroupId: string | null = null;
  private active = false;
  private readonly onStarted?: (started: TimelineStarted) => void;
  private readonly onPartial?: (partial: TimelinePartial, correlation: Correlation) => void;
  private readonly prepareStarted?: TimelineRuntimeOptions["prepareStarted"];
  private readonly onRunEndPending?: TimelineRuntimeOptions["onRunEndPending"];

  constructor(private readonly parseSessionEntries: SessionEntryParser, options: TimelineRuntimeOptions = {}) {
    this.onStarted = options.onStarted;
    this.onRunEndPending = options.onRunEndPending;
    this.prepareStarted = options.prepareStarted;
    this.onPartial = options.onPartial;
    this.publications = new TimelinePublications((event, correlation) => {
      options.onPublished?.(event, correlation);
      if (event.kind === "tool") {
        this.toolAssociations.complete(event.tool_call_id, "tool_ref" in event ? event.tool_ref : undefined);
        if ("tool_ref" in event) {
          const preparing = this.preparingContext.get(event.tool_call_id);
          if (preparing?.callEntryId === event.tool_ref.call_entry_id) this.toolPreparation.close(event.tool_call_id);
          toolDetailStore.remove(this.detailKey(event.tool_ref));
        }
      }
    }, options.onDiscarded);
  }

  attach(sessionManager: SessionManager): void {
    if (this.sessionManager === sessionManager) return;
    this.sessionManager = sessionManager;
    this.resetState();
  }

  resetSession(sessionManager: SessionManager): void {
    this.sessionManager = sessionManager;
    this.resetState();
  }

  private resetState(): void {
    this.epoch = 0;
    this.activeGroupId = null;
    this.active = false;
    this.publications.reset();
    this.pendingByRole.user = [];
    this.pendingByRole.assistant = [];
    this.pendingByRole.toolResult = [];
    this.clearPreparation();
    this.steers.clear();
  }

  get sessionId(): string | null {
    return this.sessionManager?.getSessionId() ?? null;
  }

  /** 会话头记录的工作目录；工具摘要据此显示相对路径。 */
  private sessionCwd(manager: SessionManager | null = this.sessionManager): string | undefined {
    return manager?.getCwd();
  }

  get hasPendingMessage(): boolean {
    return Object.values(this.pendingByRole).some((messages) => messages.length > 0);
  }

  get leafId(): string | null {
    const leafId = this.sessionManager?.getLeafId();
    return leafId ?? null;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  get currentGroupId(): string | null {
    return this.activeGroupId;
  }

  getPublishedEvents(): readonly TimelineEvent[] {
    return this.publications.events();
  }

  getCorrelation(message: object): Correlation | undefined {
    return this.messageCorrelations.get(message);
  }

  publishSessionEntry(entry: SessionEntry, sessionManager: SessionManager): TimelineEvent | null {
    this.attach(sessionManager);
    const event = this.recover(sessionManager).find((candidate) => candidate.event_id === entry.id) ?? null;
    if (!event) return null;
    this.publications.publish(event, { origin: "unknown", delivery: "unknown" });
    return event;
  }

  runWithCorrelation<T>(correlation: Correlation, callback: () => T): T {
    return this.correlations.run(correlation, callback);
  }

  /** 登记即将以 steer 投递的用户消息；其 message_start 不在本次调用的 ALS 范围内。 */
  canExpectSteer(): boolean {
    return this.steers.hasCapacity();
  }

  expectSteer(content: unknown, correlation: Correlation): boolean {
    return this.steers.expect(content, correlation);
  }

  /** SDK 同步拒绝 steer 时撤销登记，避免遗留登记被后续相同内容的消息取走。 */
  discardSteer(correlation: Correlation): void {
    this.steers.discard(correlation);
  }

  currentCorrelation(): Correlation | undefined {
    return this.correlations.getStore();
  }

  /** 只有调用方从公开队列取得唯一原生对象后才登记；不使用文本猜测。 */
  bindSteerMessage(message: object, correlation: Correlation): void { this.explicitSteers.set(message, correlation); }
  unbindSteerMessage(message: object): void { this.explicitSteers.delete(message); }

  onAgentStart(initialGroupId: string | null = null): void {
    this.epoch += 1;
    this.active = true;
    this.activeGroupId = initialGroupId ?? randomUUID();
  }

  /** SDK 的 turn_end 发生在本轮消息持久化之后，接管异步 message_end 尚未完成的发布。 */
  onTurnEnd(sessionManager: SessionManager): void {
    if (this.sessionManager !== sessionManager) return;
    this.deferConfirmedFiles(sessionManager);
    this.publications.flush(() => this.recoverForPublication(sessionManager));
  }

  /** 为本次运行的组写入 run_end marker，并在同组正式消息发布之后推送。 */
  onAgentEnd(messages?: readonly unknown[]): void {
    const sessionManager = this.sessionManager;
    if (sessionManager) this.deferConfirmedFiles(sessionManager);
    if (this.activeGroupId && sessionManager) {
      const markerId = sessionManager.appendCustomEntry(TIMELINE_MARKER, runEndMarker(this.activeGroupId, runEndStatus(messages)));
      this.onRunEndPending?.(this.activeGroupId, markerId);
      this.publishWhenVisible(sessionManager, markerId, { origin: "unknown", delivery: "unknown" });
    }
    this.active = false;
    this.activeGroupId = null;
    this.pendingByRole.user = [];
    this.pendingByRole.assistant = [];
    this.pendingByRole.toolResult = [];
    this.clearPreparation();
  }

  private clearPreparation(): void {
    this.toolAssociations.clear();
    toolDetailStore.clearPrefix(this.detailPrefix);
    this.toolPreparation.clear();
    this.preparingContext.clear();
  }

  onMessageStart(message: unknown, sessionManager: SessionManager, retryCount = 0): TimelineStarted | null {
    this.attach(sessionManager);
    this.deferConfirmedFiles(sessionManager);
    const record = this.asMessageRecord(message);
    if (!record) return null;
    if (!this.active) this.onAgentStart();
    const correlation = this.correlationFor(message);
    const groupId = this.activeGroupId!;
    const user = record.role === "user" ? projectUserContent(record.content) : undefined;
    const markerData = this.buildMarker(record.role, groupId, correlation, retryCount, user?.invocation);
    const markerId = sessionManager.appendCustomEntry(TIMELINE_MARKER, markerData);
    if (!isMessageMarker(markerData)) return null;
    const marker: MessageMarker = { ...markerData, event_id: markerId };
    const objectMessage = message as object;
    this.messageCorrelations.set(objectMessage, correlation);
    const pending = { message: objectMessage, role: record.role, marker, correlation, identity: this.messageIdentity(record) };
    this.pending.set(objectMessage, pending);
    this.pendingByRole[record.role].push(pending);
    let started: TimelineStarted = {
      eventId: markerId,
      groupId,
      role: record.role,
      correlation: { ...correlation },
      // 正常附件由 prepareStarted 用正式元信息替换；未绑定时开始态也不可暴露原生正文。
      blocks: user && hasNativeAttachmentContent(record.content) ? attachmentUnavailableBlocks() : user?.blocks ?? [],
    };
    started = this.prepareStarted?.(started, sessionManager, this) ?? started;
    this.onStarted?.(started);
    return started;
  }

  onMessageUpdate(event: MessageUpdateEvent, sessionManager: SessionManager): void {
    if (this.sessionManager !== sessionManager || this.messageRole(event.message) !== "assistant") return;
    const pending = this.findPending(event.message, "assistant");
    if (!pending) return;
    const update = event.assistantMessageEvent;
    // 正式 blocks 会移除 toolCall；流式 ID 使用同一投影索引，避免完成时重建正文节点。
    const contentIndex = "contentIndex" in update ? this.assistantBlocks(update.partial.content.slice(0, update.contentIndex)).length : 0;
    if (update.type === "text_start") {
      this.publishPartial(pending, "assistant", contentIndex, "running");
    } else if (update.type === "thinking_start") {
      this.publishPartial(pending, "thinking", contentIndex, "running");
    } else if (update.type === "text_delta" && update.delta) {
      this.publishPartial(pending, "assistant", contentIndex, "delta", update.delta);
    } else if (update.type === "thinking_delta" && update.delta) {
      this.publishPartial(pending, "thinking", contentIndex, "delta", update.delta);
    } else if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
      const call = preparingCall(update.partial.content[update.contentIndex], this.sessionCwd());
      if (call) this.prepareTool(pending, call, false, (update.partial.content[update.contentIndex] as { arguments?: unknown }).arguments);
    } else if (update.type === "toolcall_end") {
      this.toolAssociations.indexAssistantContent([update.toolCall], {
        groupId: pending.marker.group_id,
        callEntryId: pending.marker.event_id,
        correlation: { ...pending.correlation },
      });
      const call = preparingCall(update.toolCall, this.sessionCwd());
      if (call) this.prepareTool(pending, call, true, update.toolCall.arguments);
    }
  }

  /** 模型仍在生成调用：以准备中 partial 提前显示工具行，执行开始后由同一 partial_id 原位转为运行。 */
  private prepareTool(pending: PendingMessage, call: PreparingCall, final = false, args?: unknown): void {
    const previous = this.preparingContext.get(call.id);
    if (previous && previous.callEntryId !== pending.marker.event_id) this.toolPreparation.reopen(call.id);
    if (this.toolPreparation.isClosed(call.id)) return;
    this.preparingContext.set(call.id, { groupId: pending.marker.group_id, callEntryId: pending.marker.event_id, correlation: { ...pending.correlation } });
    const ref = { call_entry_id: pending.marker.event_id, tool_call_id: call.id };
    toolDetailStore.put(this.detailKey(ref), previewContent({ tool_ref: ref, tool: call.tool, status: "preparing" }, args));
    this.toolPreparation.update(call, final);
  }

  private publishPreparing(call: PreparingCall): void {
    const context = this.preparingContext.get(call.id);
    const sessionId = this.sessionId;
    if (!context || !sessionId) return;
    const toolRef = { call_entry_id: context.callEntryId, tool_call_id: call.id };
    const partial = toolPartial(call.id, { ...context, tool: call.tool, summary: call.summary, toolRef }, { sessionId, leafId: this.leafId }, undefined, true);
    if (partial) this.onPartial?.(partial, { ...context.correlation });
  }

  onMessageEnd(message: unknown, sessionManager: SessionManager): void {
    this.attach(sessionManager);
    if (typeof message !== "object" || message === null) return;
    const objectMessage = message as object;
    const role = this.messageRole(message);
    const pending = role ? this.findPending(message, role) : undefined;
    if (!pending) return;
    if (pending.role === "assistant") {
      this.toolPreparation.settle();
      this.toolAssociations.indexAssistantContent(this.asMessageRecord(message)?.content, {
        groupId: pending.marker.group_id,
        callEntryId: pending.marker.event_id,
        correlation: { ...pending.correlation },
      });
    }
    this.pending.delete(pending.message);
    this.pending.delete(objectMessage);
    this.pendingByRole[pending.role] = this.pendingByRole[pending.role].filter((candidate) => candidate !== pending);
    this.publishWhenVisible(sessionManager, pending.marker.event_id, pending.correlation);
    // message_end 在 SDK 写盘前触发；下轮任务只读核验，turn_end 兜底晚结束的扩展 handler。
    setImmediate(() => {
      if (this.sessionManager === sessionManager) this.deferConfirmedFiles(sessionManager);
    });
  }

  confirmedPublications(manager: SessionManager) {
    return collectPublications(manager, this.parseSessionEntries);
  }

  private deferConfirmedFiles(manager: SessionManager): void {
    const published = new Set(this.publications.events().map((event) => event.event_id));
    for (const id of this.confirmedPublications(manager).keys()) {
      if (!published.has(id)) this.publishWhenVisible(manager, id, { origin: "unknown", delivery: "unknown" });
    }
  }

  appendDeferredCustom(sessionManager: SessionManager, customType: string, data: unknown): string {
    this.attach(sessionManager);
    const id = sessionManager.appendCustomEntry(customType, data);
    this.publishWhenVisible(sessionManager, id, { origin: "unknown", delivery: "unknown" });
    return id;
  }

  /**
   * 只对仍可能补齐目标的 marker 保留 cutoff：被下一 marker、硬边界或角色不符终止的 marker
   * 不会再补齐，继续挡住后续正式事件只会让已可见内容永久滞后。
   */
  private recoverForPublication(manager: SessionManager): TimelineEvent[] {
    const events = this.recover(manager);
    const visible = new Set(events.map((event) => event.event_id));
    const branch = manager.getBranch();
    const cutoff = this.publicationCutoff(branch, visible);
    if (cutoff < 0) return events;
    const before = new Set(branch.slice(0, cutoff).map((entry) => entry.id));
    const files = this.confirmedPublications(manager);
    return events.filter((event) => files.has(event.event_id)
      ? files.get(event.event_id)!.branchPosition < cutoff
      : before.has(event.event_id));
  }

  private publicationCutoff(branch: readonly SessionEntry[], visible: ReadonlySet<string>): number {
    for (let index = 0; index < branch.length; index += 1) {
      const entry = branch[index]!;
      if (entry.type !== "custom" || entry.customType !== TIMELINE_MARKER) continue;
      const marker = this.parseMarker(entry.data);
      if (!marker || !isMessageMarker(marker) || visible.has(entry.id)) continue;
      const scan = scanTargetAfterMarker(branch, index, this.roleForMarker(marker));
      // 扫描到目标却未能投影时同样保留门槛：不能把“未恢复”一律当成可放行。
      if (scan.status !== "orphaned") return index;
    }
    return -1;
  }

  private publishWhenVisible(sessionManager: SessionManager, markerId: string, correlation: Correlation): void {
    this.publications.defer(markerId, correlation,
      () => this.sessionManager === sessionManager ? this.recoverForPublication(sessionManager) : [],
      () => this.sessionManager === sessionManager && sessionManager.getBranch().some((entry) => entry.type === "custom"
        && entry.id === markerId));
  }

  onToolExecutionStart(event: ToolExecutionStartEvent, sessionManager: SessionManager): void {
    if (this.sessionManager !== sessionManager || !this.active) return;
    const preparing = this.preparingContext.get(event.toolCallId);
    const fallback = this.activeGroupId && preparing ? {
      groupId: this.activeGroupId,
      callEntryId: preparing.callEntryId,
      correlation: this.currentCorrelation() ?? { origin: "unknown" as const, delivery: "unknown" as const },
    } : undefined;
    this.toolPreparation.close(event.toolCallId);
    const association = this.toolAssociations.start(event.toolCallId, event.toolName, event.args, fallback);
    if (association) toolDetailStore.put(this.detailKey(association.toolRef), previewContent({ tool_ref: association.toolRef, tool: association.tool, status: "running" }, event.args));
    this.publishToolPartial(event.toolCallId);
  }

  onToolExecutionUpdate(event: ToolExecutionUpdateEvent, sessionManager: SessionManager): void {
    if (this.sessionManager !== sessionManager || !this.active) return;
    this.publishToolPartial(event.toolCallId, event.partialResult);
  }

  onToolExecutionEnd(event: ToolExecutionEndEvent, sessionManager: SessionManager): void {
    if (this.sessionManager !== sessionManager || !this.active) return;
    this.publishToolPartial(event.toolCallId, event.result);
  }

  private publishToolPartial(toolCallId: string, result?: unknown): void {
    const association = this.toolAssociations.get(toolCallId);
    const sessionId = this.sessionId;
    const leafId = this.leafId;
    if (!association || !sessionId) return;
    if (result !== undefined) {
      const previous = toolDetailStore.get(this.detailKey(association.toolRef));
      toolDetailStore.put(this.detailKey(association.toolRef), previewContent({ tool_ref: association.toolRef, tool: association.tool, status: "running" }, previous?.args ?? "[preview unavailable]", toolDetailResult(association.tool, result)));
    }
    const partial = toolPartial(toolCallId, association, { sessionId, leafId }, result);
    const previous = this.toolPartialWatermarks.get(association);
    // 输出变化已走独立详情快照；摘要状态未变时不再向所有页面重复广播。
    if (previous?.leafId === leafId && previous.status === partial.status) return;
    this.toolPartialWatermarks.set(association, { leafId, status: partial.status });
    this.onPartial?.(partial, { ...association.correlation });
  }

  detailKey(ref: ToolRef): string { return this.detailPrefix + JSON.stringify([this.sessionId, ref.call_entry_id, ref.tool_call_id]); }

  details(ref: ToolRef, groupId: string): DetailResult {
    const manager = this.sessionManager;
    if (!manager) return { code: "unavailable", terminal: true };
    const active = this.toolAssociations.find(ref);
    const preparing = this.preparingContext.get(ref.tool_call_id);
    const isPreparing = preparing?.callEntryId === ref.call_entry_id && preparing.groupId === groupId
      && !this.toolPreparation.isClosed(ref.tool_call_id);
    // 高频预览不重建历史；正式发布会移除运行关联，随后才从原生记录读取最终内容。
    if (active?.groupId === groupId || isPreparing) {
      if (!manager.getBranch().some((entry) => entry.id === ref.call_entry_id)) return { code: "not_found", terminal: true };
      const preview = toolDetailStore.get(this.detailKey(ref));
      return preview ? { content: preview } : { code: "unavailable", terminal: !this.active };
    }
    const event = this.recover(manager).find((event) => event.kind === "tool" && "tool_ref" in event
      && event.tool_ref.call_entry_id === ref.call_entry_id && event.tool_ref.tool_call_id === ref.tool_call_id && event.group_id === groupId);
    if (!event) return { code: "not_found", terminal: true };
    const final = sessionToolDetails(manager, ref);
    return "content" in final ? final : { ...final, terminal: true };
  }

  resolveUserMessage(manager: SessionManager, messageId: string): TimelineUserTarget | undefined {
    const branch = manager.getBranch();
    const index = branch.findIndex((entry) => entry.id === messageId);
    const entry = branch[index];
    if (!entry) return;
    let target: MessageEntry;
    let senderRef: string | undefined;
    if (entry.type === "custom" && entry.customType === TIMELINE_MARKER) {
      const marker = this.parseMarker(entry.data);
      if (marker?.kind !== "user") return;
      const scan = scanTargetAfterMarker(branch, index, "user");
      if (scan.status !== "matched") return;
      target = scan.entry;
      senderRef = marker.sender_ref;
    } else if (entry.type === "message" && entry.message.role === "user") {
      // 已有 marker 的消息不同时接受隐藏的原生 ID；孤立 marker 与历史恢复使用同一判定。
      for (let previous = index - 1; previous >= 0; previous -= 1) {
        const candidate = branch[previous]!;
        if (candidate.type === "custom" && candidate.customType === TIMELINE_MARKER) {
          if (this.parseMarker(candidate.data)?.kind === "user" && scanTargetAfterMarker(branch, previous, "user").status === "matched") return;
          break;
        }
        if (candidate.type !== "custom" && candidate.type !== "model_change") break;
      }
      target = entry;
    } else return;
    if (target.message.role !== "user") return;
    const { messages, unavailable } = collectBranchAttachments(branch);
    const metadata = messages.get(messageId);
    const attachment = metadata?.sender_ref === senderRef ? metadata : undefined;
    const content = target.message.content;
    // 撤回会导航分支并回填展示内容，不能把占位符当原稿，也不能重新授权异常原件。
    if (!attachment && (unavailable.has(target.id) || hasNativeAttachmentContent(content))) return;
    const hasInlineImages = Array.isArray(content) && content.some(({ type }) => type === "image");
    return { nativeId: target.id, parentId: target.parentId, hasInlineImages, attachment, senderRef };
  }

  recover(sessionManager: SessionManager): TimelineEvent[] {
    this.attach(sessionManager);
    const branch = sessionManager.getBranch();
    const legacyGroup = `legacy:${sessionManager.getSessionId()}`;
    const recoveryTools = recoverToolCalls(branch, this.sessionCwd(sessionManager));
    const files = this.confirmedPublications(sessionManager);
    const positions = new Map(branch.map((entry, index) => [entry.id, index]));
    const { messages: attachmentMessages, unavailable, hidden } = collectBranchAttachments(branch, positions);
    const matched = new Set<string>();
    const recovered: TimelineProjection[] = [];
    for (let index = 0; index < branch.length; index += 1) {
      const entry = branch[index]!;
      if (entry.type !== "custom" || entry.customType !== TIMELINE_MARKER) continue;
      const markerData = this.parseMarker(entry.data);
      if (markerData && isRunEndMarker(markerData)) {
        const base = { event_id: entry.id, session_id: sessionManager.getSessionId(), leaf_id: sessionManager.getLeafId() ?? null, timestamp: this.timestamp(entry.timestamp) };
        recovered.push({ event: runEndEvent(markerData, base), branchPosition: index });
        continue;
      }
      if (!markerData || !isMessageMarker(markerData)) continue;
      const marker: MessageMarker = { ...markerData, event_id: entry.id };
      const scan = scanTargetAfterMarker(branch, index, this.roleForMarker(marker));
      if (scan.status !== "matched") continue;
      const target = scan.entry;
      matched.add(target.id);
      const event = this.toTimelineEvent(target, marker, this.correlationFromMarker(marker), sessionManager,
        recoveryTools.get(target.id), attachmentMessages.get(marker.event_id), unavailable.has(target.id));
      if (event) recovered.push({ event, branchPosition: positions.get(target.id)! });
    }
    for (const [branchPosition, entry] of branch.entries()) {
      let event: TimelineEvent | null = null;
      if (entry.type === "message" && !matched.has(entry.id)) {
        const role = this.messageRole(entry.message);
        if (role) {
          const marker: MessageMarker = role === "user"
            ? { version: 2, event_id: entry.id, group_id: legacyGroup, kind: "user", origin: "unknown", delivery: "unknown" }
            : { version: 2, event_id: entry.id, group_id: legacyGroup, kind: role === "assistant" ? "assistant" : "tool" };
          event = this.toTimelineEvent(entry, marker, this.correlationFromMarker(marker), sessionManager,
            recoveryTools.get(entry.id), undefined, unavailable.has(entry.id));
        }
      } else if (entry.type !== "message" && !hidden.has(entry.id)) {
        event = systemTimelineEvent(entry, sessionManager, this.timestamp(entry.timestamp), files.get(entry.id));
      }
      if (event) recovered.push({ event, branchPosition: files.get(entry.id)?.branchPosition ?? branchPosition });
    }
    return sequenceTimelineProjections(recovered);
  }

  private findPending(message: unknown, role: MessageRole): PendingMessage | undefined {
    if (typeof message !== "object" || message === null) return undefined;
    const direct = this.pending.get(message);
    if (direct?.role === role && this.pendingByRole[role].includes(direct)) return direct;
    const record = this.asMessageRecord(message);
    const identity = record ? this.messageIdentity(record) : null;
    if (!identity) return undefined;
    return this.pendingByRole[role].find((candidate) => candidate.identity === identity);
  }

  private messageIdentity(message: MessageRecord): string | null {
    if (typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp)) return null;
    return [message.role, message.timestamp, message.api ?? "", message.provider ?? "", message.model ?? ""].join(":");
  }

  private publishPartial(
    pending: PendingMessage,
    kind: "assistant" | "thinking",
    contentIndex: number,
    status: "running" | "delta",
    delta?: string,
  ): void {
    const sessionId = this.sessionId;
    const leafId = this.leafId;
    const groupId = pending.marker.group_id;
    if (!sessionId || !groupId) return;
    const publish = (chunk?: string): void => {
      const partial: TimelinePartial = {
        protocol_version: WIRE_SESSION_VERSION,
        type: "timeline_partial",
        session_id: sessionId,
        leaf_id: leafId,
        group_id: groupId,
        partial_id: `${pending.marker.event_id}:${kind}:${contentIndex}`,
        kind,
        status,
        ...(chunk === undefined ? {} : { delta: chunk }),
      };
      this.onPartial?.(partial, { ...pending.correlation });
    };
    if (delta === undefined) {
      publish();
      return;
    }
    for (const chunk of partialDeltaChunks(delta)) publish(chunk);
  }

  private correlationFor(message: unknown): Correlation {
    const existing = this.currentCorrelation();
    if (this.asMessageRecord(message)?.role === "user") {
      const objectMessage = message as object;
      const explicit = this.explicitSteers.get(objectMessage);
      if (explicit) { this.explicitSteers.delete(objectMessage); return { ...explicit }; }
      // 新请求在自身 ALS 内开始时以它为准，并撤销其 steer 登记（空闲时 steer 会立即开始）。
      if (existing && !this.startedUserCorrelations.has(existing)) {
        this.startedUserCorrelations.add(existing);
        this.steers.discard(existing);
        return { ...existing };
      }
      // ALS 已被发起本轮的消息使用或不存在：插入的消息在本轮边界开始，按内容取回自己的关联。
      const steered = this.steers.take((message as { content?: unknown }).content);
      if (steered) return steered;
      if (existing) return { origin: 'unknown', delivery: 'unknown' };
    }
    if (existing) return { ...existing };
    const objectMessage = typeof message === "object" && message !== null ? message : null;
    const known = objectMessage ? this.messageCorrelations.get(objectMessage) : undefined;
    return known ? { ...known } : { origin: "unknown", delivery: "unknown" };
  }

  private buildMarker(role: MessageRole, groupId: string, correlation: Correlation, retryCount: number, invocation?: string): MarkerV2 {
    if (role === "user") {
      const marker: Record<string, unknown> = {
        version: 2, group_id: groupId, kind: "user",
        origin: correlation.origin, delivery: correlation.delivery,
      };
      if (correlation.senderRef !== undefined) marker.sender_ref = correlation.senderRef;
      if (correlation.origin === "pwa" && invocation && invocation === correlation.skillInvocation) marker.skill_ref = true;
      return MarkerSchemaV2.parse(marker) as MessageMarker;
    }
    // 仅在重试实际开始输出时关联 SDK 计数，等待中取消不计次；不能从历史失败条数推断。
    return MarkerSchemaV2.parse({ version: 2, group_id: groupId, kind: role === "assistant" ? "assistant" : "tool",
      ...(role === "assistant" && retryCount > 0 ? { retry_count: retryCount } : {}),
    });
  }

  private parseMarker(data: unknown): MarkerV2 | null {
    const parsed = MarkerSchemaV2.safeParse(data);
    return parsed.success ? parsed.data : null;
  }

  private correlationFromMarker(marker: MarkerV2): Correlation {
    if (marker.kind !== "user") return { origin: "unknown", delivery: "unknown" };
    return {
      origin: marker.origin,
      delivery: marker.delivery,
      ...(marker.sender_ref ? { senderRef: marker.sender_ref } : {}),
    };
  }

  private roleForMarker(marker: MarkerV2): MessageRole {
    if (marker.kind === "user") return "user";
    return marker.kind === "assistant" ? "assistant" : "toolResult";
  }

  private toTimelineEvent(
    entry: MessageEntry,
    marker: MessageMarker,
    correlation: Correlation,
    sessionManager: SessionManager,
    association?: ToolCallDetails,
    attachmentMetadata?: AttachmentMetadata,
    unavailableAttachment = false,
  ): TimelineEvent | null {
    const message = this.asMessageRecord(entry.message);
    if (!message) return null;
    const sessionId = sessionManager.getSessionId();
    const timestamp = this.timestamp(entry.timestamp, message.timestamp);
    const leafId = sessionManager.getLeafId() ?? null;
    const base = { event_id: marker.event_id, session_id: sessionId, leaf_id: leafId, timestamp };
    const groupId = marker.group_id;
    if (!groupId) return null;
    if (message.role === "user") {
      if (marker.kind !== "user") return null;
      const senderRef = marker.sender_ref ? { sender_ref: marker.sender_ref } : {};
      const attachment = attachmentMetadata?.sender_ref === marker.sender_ref ? attachmentMetadata : undefined;
      const { blocks, invocation } = !attachment && (unavailableAttachment || hasNativeAttachmentContent(message.content))
        ? { blocks: attachmentUnavailableBlocks(), invocation: undefined } : projectUserContent(message.content);
      const skill = marker.skill_ref && invocation && (!attachment || attachment.text.split(" ", 1)[0] === invocation);
      return TimelineEventSchema.parse({
        ...base, group_id: groupId, kind: "user", message_id: marker.event_id,
        blocks: attachment ? attachmentDisplayBlocks(attachment) : blocks,
        ...(skill ? { skill_ref: true } : {}),
        origin: correlation.origin, delivery: correlation.delivery,
        status: "committed", ...senderRef,
      });
    }
    if (message.role === "assistant") {
      if (message.stopReason === "error") {
        return TimelineEventSchema.parse({
          ...base,
          group_id: groupId,
          kind: "provider_error",
          ...providerErrorDetails(message),
          ...("retry_count" in marker ? { retry_count: marker.retry_count } : {}),
        });
      }
      return TimelineEventSchema.parse({
        ...base, group_id: groupId, kind: "assistant", blocks: this.assistantBlocks(message.content),
        status: message.stopReason === "aborted" ? "interrupted" : "complete",
      });
    }
    return toolTimelineEvent(base, groupId, message, association);
  }

  private asMessageRecord(value: unknown): MessageRecord | null {
    if (typeof value !== "object" || value === null) return null;
    const record = value as Partial<MessageRecord>;
    const role = record.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult") return null;
    return record as MessageRecord;
  }

  private messageRole(value: unknown): MessageRole | null {
    return this.asMessageRecord(value)?.role ?? null;
  }

  private timestamp(entryTimestamp: string, messageTimestamp?: number): number {
    const entryMs = Date.parse(entryTimestamp);
    if (Number.isFinite(entryMs) && entryMs >= 0) return entryMs;
    if (typeof messageTimestamp === "number" && Number.isFinite(messageTimestamp) && messageTimestamp >= 0) return messageTimestamp;
    return Date.now();
  }

  private assistantBlocks(content: unknown): JsonValue[] {
    if (typeof content === "string") return [{ type: "text", text: content }];
    if (!Array.isArray(content)) return [];
    return content.flatMap((part): JsonValue[] => {
      if (!part || typeof part !== "object") return [];
      const item = part as { type?: unknown; text?: unknown; thinking?: unknown };
      if (item.type === "text" && typeof item.text === "string") return [{ type: "text", text: item.text }];
      if (item.type === "thinking" && typeof item.thinking === "string") return [{ type: "thinking", text: item.thinking }];
      return [];
    });
  }
}
