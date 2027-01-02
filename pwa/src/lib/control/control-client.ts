import {
  CONTROL_VERSION,
  controlRequestFitsRelayFrame,
  decodeControlEvent,
  decodeControlResponse,
  encodeControlRequest,
  matchesControlResponse,
  matchesNotificationResponse,
  matchesSessionResourceResponse,
} from "@pi-air/protocol/control";
import type {
  CompletionPage,
  CompletionRecord,
  ControlEvent,
  ControlRequest,
  ControlResponse,
  HistoryCheckpoint,
  NotificationBinding,
  NotificationBindingOperation,
  SessionHistoryVerification,
  OperationResult,
  PageActivityResult,
  ProjectPage,
  ProviderQuotaEvent,
  SessionHistoryPage,
  SessionResourceEvent,
  SessionResourceFrame,
  SessionResourceRequest,
  SlotPage,
  SlotSummary,
  WorktreeCreate,
  WorktreePage,
  WorktreeRemoval,
  WorktreeSummary,
} from "@pi-air/protocol/control";
import { identitySchema, tokenSchema, uuidSchema } from "@pi-air/protocol/outer";
import type { OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import { FileTransferError } from "../pwa/file-transfer-types";
import { FileReads } from "./file-reads";
import { ProviderQuotaSubscription, QuotaTransportDisconnected, type ProviderQuotaHandle } from "./provider-quota-subscription";

/** 单次控制请求的等待上限；超时只表示结果未知，调用方应通过 operation ledger 查询。 */
export const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
export const FILE_DIGEST_TIMEOUT_MS = 90_000;
// 与 Host 的正常退出链路配套：60 秒清理、5 秒受控终止余量和 5 秒空闲复核。
const STOP_COMPLETION_TIMEOUT_MS = 60_000 + 5_000;
const HANDOFF_TIMEOUT_MS = STOP_COMPLETION_TIMEOUT_MS + 5_000;
const WORKTREE_OPERATION_TIMEOUT_MS = 90_000;
const WORKTREE_REMOVE_TIMEOUT_MS = WORKTREE_OPERATION_TIMEOUT_MS + HANDOFF_TIMEOUT_MS;
const CONTROL_REPLY_MARGIN_MS = 5_000;
// 登录 Shell 采集 10 秒、启动与 IPC 余量 5 秒、失败退出核验 10 秒。
const WORKER_ENVIRONMENT_BUDGET_MS = 25_000;
/** 工作树准备、旧实例交接、Worker 环境采集、规划与就绪，以及回包余量。 */
export const SLOT_LAUNCH_TIMEOUT_MS = WORKTREE_OPERATION_TIMEOUT_MS + HANDOFF_TIMEOUT_MS + WORKER_ENVIRONMENT_BUDGET_MS + 2 * 20_000 + CONTROL_REPLY_MARGIN_MS;
const CONTROL_TIMEOUTS: Partial<Record<ControlRequest["type"], number>> = {
  start_slot: SLOT_LAUNCH_TIMEOUT_MS,
  resume_slot: SLOT_LAUNCH_TIMEOUT_MS,
  stop_slot: STOP_COMPLETION_TIMEOUT_MS + CONTROL_REPLY_MARGIN_MS,
  create_worktree: WORKTREE_OPERATION_TIMEOUT_MS + CONTROL_REPLY_MARGIN_MS,
  remove_worktree: WORKTREE_REMOVE_TIMEOUT_MS + CONTROL_REPLY_MARGIN_MS,
  // 清单会等正在退出或移除的槽位结算，之后还有创建时间和名称扫描（各 4 秒）。
  list_slots: WORKTREE_REMOVE_TIMEOUT_MS + 10_000,
};
/** 单实例最多同时等待的控制请求数，避免 pending 无界增长。 */
export const MAX_PENDING_CONTROL_REQUESTS = 64;

/**
 * ControlClient 只依赖这一窄接口，真实 RelayClient 在结构上满足它。
 * `state` 有意放宽为 string，以接纳更窄的 RelayClientState 联合类型。
 */
export interface ControlTransport {
  readonly ownerId: string;
  readonly state: string;
  sendRoute(route: OwnerRoute): boolean;
  on(event: "route", callback: (route: RouteToOwner) => void): () => void;
  on(event: "state", callback: (state: string) => void): () => void;
}

export interface ControlClientOptions {
  relay: ControlTransport;
  deviceId: string;
  controlRuntimeId: string;
  /** 默认每次实例新建；显式传入仅供测试或同一标签内复用通道。 */
  channelId?: string;
  /** 读取任务可在重建 ControlClient 时复用；不会改变其他控制请求的通道。 */
  fileChannelId?: string;
  timeoutMs?: number;
  onPinsChanged?: () => void;
}

/** 传输层、超时和协议错误共用一个错误类型，`code` 保留协议错误码原值。 */
export class ControlClientError extends Error {
  public readonly name = "ControlClientError";

  constructor(
    public readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** 仅由严格匹配的业务错误回包构造，不能把传输失败当成已确认失败。 */
export class ControlResponseError extends ControlClientError {}

type ResponseType = ControlResponse["type"];
type OkResult<T extends ResponseType> = Extract<ControlResponse, { type: T; status: "ok" }>["result"];

type PendingRequest = {
  readonly request: ControlRequest;
  readonly expectedType: ResponseType;
  readonly resolve: (response: ControlResponse) => void;
  readonly reject: (error: ControlClientError) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

// 同一请求的成功回包还须指向请求的资源，错配时保留 pending，不能据此投递或覆盖历史。
function matchesTarget(request: ControlRequest, response: ControlResponse): boolean {
  if (response.type === "session_resource_result") {
    return request.type === "session_resource" && matchesSessionResourceResponse(request, response);
  }
  switch (request.type) {
    case "notification_binding":
    case "page_activity":
    case "completion_list":
    case "completion_read":
      return matchesNotificationResponse(request, response);
  }
  if (response.status === "error") return true;
  switch (response.type) {
    case "provider_manage_result":
      if (request.type !== "provider_manage") return false;
      return request.operation.kind === "quotas"
        ? "quotaSubscriptionId" in response.result && response.result.quotaSubscriptionId === request.operation.subscriptionId
        : !("quotaSubscriptionId" in response.result);
    case "read_session_history_result":
      return request.type === "read_session_history" && response.result.session_id === request.session_id
        && response.result.slot_id === request.slot_id && !!request.checkpoint === (response.result.checkpoint_match !== undefined);
    case "verify_session_history_result":
      return request.type === "verify_session_history" && response.result.session_id === request.session_id
        && response.result.slot_id === request.slot_id && response.result.head_seq >= request.checkpoint.event_seq
        && (!request.snapshot_id || response.result.snapshot_id === request.snapshot_id);
    case "set_session_pin_result":
      return request.type === "set_session_pin" && response.result.slot_id === request.slot_id
        && response.result.session_id === request.session_id && (response.result.pinned_at !== undefined) === request.pinned;
    case "remove_worktree_result":
      return request.type === "remove_worktree" && response.result.worktree_id === request.worktree_id;
    case "start_slot_result": {
      if (request.type !== "start_slot") return false;
      const { slot } = response.result;
      if (slot.project_id !== request.project_id || slot.workspace?.worktree_id !== request.worktree_id) return false;
      return request.worktree_id === undefined || slot.workspace?.kind === "worktree";
    }
    default:
      return true;
  }
}

function newToken(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function assertUuid(value: string, field: string): string {
  if (!uuidSchema.safeParse(value).success) {
    throw new ControlClientError("invalid", `${field} must be a lowercase UUID`);
  }
  return value;
}

function assertIdentity(value: string, field: string): string {
  if (!identitySchema.safeParse(value).success) {
    throw new ControlClientError("invalid", `${field} must be a canonical Base64 identity`);
  }
  return value;
}

function assertToken(value: string, field: string): string {
  if (!tokenSchema.safeParse(value).success) {
    throw new ControlClientError("invalid", `${field} must be a 1..96 character route token`);
  }
  return value;
}

/**
 * 单页面标签的控制客户端：绑定一个设备控制代次和一个专属 channel_id。
 * 单次请求只发送一次；仅额度只读订阅可随传输恢复，自身不缓存业务结果。
 */
export class ControlClient {
  private readonly relay: ControlTransport;
  private readonly deviceId: string;
  private readonly controlRuntimeId: string;
  private readonly channelIdValue: string;
  private readonly reads?: FileReads;
  readonly fileChannelId: string;
  private readonly onPinsChanged?: () => void;
  private readonly timeoutMs: number | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly quotaSubscriptions = new Set<ProviderQuotaSubscription>();
  private readonly resourceListeners = new Set<(event: SessionResourceEvent) => void>();
  private readonly completionListeners = new Set<(revision: number) => void>();
  private readonly unsubscribeRoute: () => void;
  private readonly unsubscribeState: () => void;
  private closed = false;

  constructor(options: ControlClientOptions) {
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
      throw new ControlClientError("invalid", "timeoutMs must be a positive finite number");
    }
    this.relay = options.relay;
    this.deviceId = options.deviceId;
    this.controlRuntimeId = options.controlRuntimeId;
    this.channelIdValue =
      options.channelId === undefined ? newToken("channel") : assertToken(options.channelId, "channelId");
    this.fileChannelId = options.fileChannelId === undefined ? this.channelIdValue : assertToken(options.fileChannelId, "fileChannelId");
    this.timeoutMs = options.timeoutMs;
    this.onPinsChanged = options.onPinsChanged;
    this.unsubscribeRoute = this.relay.on("route", (route) => this.handleRoute(route));
    this.unsubscribeState = this.relay.on("state", (state) => this.handleState(state));
    this.reads = FileReads.create(this.relay, this.deviceId, this.controlRuntimeId);
  }

  get channelId(): string {
    return this.channelIdValue;
  }

  /** 只释放本客户端的监听与 pending；共享的 Relay 传输由上层管理。 */
  close(): void {
    if (this.closed) return;
    const subscriptions = [...this.quotaSubscriptions];
    this.quotaSubscriptions.clear();
    for (const subscription of subscriptions) subscription.close();
    this.closed = true;
    this.reads?.close();
    this.resourceListeners.clear();
    this.completionListeners.clear();
    this.unsubscribeRoute();
    this.unsubscribeState();
    this.failPending("closed", "control client is closed");
    for (const subscription of subscriptions) subscription.disconnect(true);
  }

  async listProjects(cursor?: string): Promise<ProjectPage> {
    const response = await this.send(
      {
        type: "list_projects",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        ...(cursor === undefined ? {} : { cursor: assertUuid(cursor, "cursor") }),
      },
      "list_projects_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "list_projects failed");
    return response.result;
  }

  async providers(projectId:string, operation:import('@pi-air/protocol/control').ProviderOperation) {
    const fetchPage = async (op:typeof operation) => {
      const response=await this.send({type:'provider_manage',operation:op,project_id:assertUuid(projectId,'projectId'),control_version:CONTROL_VERSION,request_id:newToken('request'),channel_id:this.channelIdValue},'provider_manage_result');
      if(response.status==='error')throw new ControlResponseError(response.error.code,'配置操作失败');
      return response.result;
    };
    const result=await fetchPage(operation);
    if('snapshot' in result){
      let cursor=result.next;
      while(cursor){
        const page=await fetchPage({kind:'read',offset:cursor});
        if(!('snapshot' in page)||page.snapshot.revision!==result.snapshot.revision||page.next&&page.next<=cursor) throw new Error('配置已变化');
        result.snapshot.catalog.push(...page.snapshot.catalog);cursor=page.next;
      }
    }
    return result;
  }

  subscribeProviderQuota(
    projectId: string,
    groupId: string,
    onUpdate: (update: ProviderQuotaEvent["update"]) => void,
    onError: (error: unknown) => void,
  ): ProviderQuotaHandle {
    assertUuid(projectId, "projectId");
    assertUuid(groupId, "groupId");
    if (this.closed) throw new ControlClientError("closed", "control client is closed");
    const close = () => {
      if (this.quotaSubscriptions.delete(subscription)) subscription.close();
    };
    const subscription = new ProviderQuotaSubscription(projectId, groupId, async (operation, signal) => {
      const response = await this.send({
        type: "provider_manage",
        operation,
        project_id: projectId,
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
      }, "provider_manage_result", signal);
      if (response.status === "ok") return;
      const error = new ControlResponseError(response.error.code, "quota operation failed");
      if (operation.action === "refresh" && (error.code === "unauthorized" || error.code === "project_unavailable" || error.code === "not_found" || error.code === "stale")) {
        if (!signal?.aborted) subscription.invalidate(error);
      }
      throw error;
    }, update => {
      if (update.kind === "closed") close();
      onUpdate(update);
    }, error => {
      if (!(error instanceof QuotaTransportDisconnected)) close();
      onError(error);
    });
    this.quotaSubscriptions.add(subscription);
    if (this.relay.state === "open") subscription.connect();
    else onError(new QuotaTransportDisconnected());
    return { refresh: () => subscription.refresh(), close };
  }

  async inspectProjectLaunch(projectId: string, provider_selection?: import("@pi-air/protocol/control").ProviderSelection,
    worktreeId?: string, skipBranch = false): Promise<OkResult<"inspect_project_launch_result">> {
    const response = await this.send(
      {
        type: "inspect_project_launch", provider_selection, ...(skipBranch && { skip_branch: true }),
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        project_id: assertUuid(projectId, "projectId"),
        ...(worktreeId === undefined ? {} : { worktree_id: worktreeId }),
      },
      "inspect_project_launch_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "inspect_project_launch failed");
    return response.result;
  }

  async listProjectModels(projectId: string, cursor?: string,provider_selection?:import("@pi-air/protocol/control").ProviderSelection): Promise<OkResult<"list_project_models_result">> {
    const response = await this.send(
      {
        type: "list_project_models", provider_selection,
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        project_id: assertUuid(projectId, "projectId"),
        ...(cursor === undefined ? {} : { cursor: assertToken(cursor, "cursor") }),
      },
      "list_project_models_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "list_project_models failed");
    return response.result;
  }

  async listProjectCommands(projectId: string, cursor?: string): Promise<OkResult<"list_project_commands_result">> {
    const response = await this.send(
      {
        type: "list_project_commands",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        project_id: assertUuid(projectId, "projectId"),
        ...(cursor === undefined ? {} : { cursor: assertToken(cursor, "cursor") }),
      },
      "list_project_commands_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "list_project_commands failed");
    return response.result;
  }

  async setSessionPin(slotId: string, sessionId: string, pinned: boolean) {
    const response = await this.send({
      type: "set_session_pin", control_version: CONTROL_VERSION, request_id: newToken("request"), channel_id: this.channelIdValue,
      slot_id: assertUuid(slotId, "slotId"), session_id: assertUuid(sessionId, "sessionId"), pinned,
    }, "set_session_pin_result");
    if (response.status === "error") throw new ControlResponseError(response.error.code, "set_session_pin failed");
    return response.result;
  }

  async notificationBinding(operation: NotificationBindingOperation): Promise<NotificationBinding> {
    const response = await this.send({
      type: "notification_binding", control_version: CONTROL_VERSION,
      request_id: newToken("request"), channel_id: this.channelIdValue, operation: { ...operation },
    }, "notification_binding_result");
    if (response.status === "error") throw new ControlResponseError(response.error.code, "notification_binding failed");
    return response.result;
  }

  async pageActivity(activity: { sequence: number; active: boolean; idle_ms: number; pairing_id?: string }): Promise<PageActivityResult> {
    const response = await this.send({
      ...activity, type: "page_activity", control_version: CONTROL_VERSION,
      request_id: newToken("request"), channel_id: this.channelIdValue,
    }, "page_activity_result");
    if (response.status === "error") throw new ControlResponseError(response.error.code, "page_activity failed");
    return response.result;
  }

  async listCompletions(query?: { cursor?: string; slot_ids?: string[] }): Promise<CompletionPage> {
    const response = await this.send({
      type: "completion_list", control_version: CONTROL_VERSION,
      request_id: newToken("request"), channel_id: this.channelIdValue,
      cursor: query?.cursor, slot_ids: query?.slot_ids?.slice(),
    }, "completion_list_result");
    if (response.status === "error") throw new ControlResponseError(response.error.code, "completion_list failed");
    return response.result;
  }

  async readCompletion(target: Pick<CompletionRecord, "slot_id" | "session_id" | "result_id" | "revision">): Promise<CompletionPage> {
    const response = await this.send({
      slot_id: target.slot_id, session_id: target.session_id, result_id: target.result_id, revision: target.revision,
      type: "completion_read", control_version: CONTROL_VERSION,
      request_id: newToken("request"), channel_id: this.channelIdValue,
    }, "completion_read_result");
    if (response.status === "error") throw new ControlResponseError(response.error.code, "completion_read failed");
    return response.result;
  }

  onCompletionsChanged(handler: (revision: number) => void): () => void {
    if (this.closed) throw new ControlClientError("closed", "control client is closed");
    this.completionListeners.add(handler);
    return () => { this.completionListeners.delete(handler); };
  }

  async listSlots(cursor?: string): Promise<SlotPage> {
    return this.readSlots(cursor === undefined ? {} : { cursor: assertToken(cursor, "cursor") });
  }

  async listSlotsById(slotIds: readonly string[]): Promise<SlotPage> {
    return this.readSlots({ slot_ids: [...slotIds] });
  }

  private async readSlots(query: Pick<Extract<ControlRequest, { type: "list_slots" }>, "cursor" | "slot_ids">): Promise<SlotPage> {
    const response = await this.send(
      {
        type: "list_slots",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        ...query,
      },
      "list_slots_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "list_slots failed");
    return response.result;
  }

  async listWorktrees(projectId: string, cursor?: string): Promise<WorktreePage> {
    const response = await this.send(
      {
        type: "list_worktrees",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        project_id: assertUuid(projectId, "projectId"),
        ...(cursor === undefined ? {} : { cursor: assertToken(cursor, "cursor") }),
      },
      "list_worktrees_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "list_worktrees failed");
    return response.result;
  }

  async createWorktree(projectId: string, worktree: WorktreeCreate): Promise<WorktreeSummary> {
    const response = await this.send(
      {
        type: "create_worktree",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        project_id: assertUuid(projectId, "projectId"),
        worktree,
      },
      "create_worktree_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "create_worktree failed");
    return response.result;
  }

  async removeWorktree(projectId: string, worktree: WorktreeSummary, deleteBranch: boolean): Promise<WorktreeRemoval> {
    const response = await this.send(
      {
        type: "remove_worktree",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        project_id: assertUuid(projectId, "projectId"),
        worktree_id: worktree.worktree_id,
        head: worktree.head,
        ...(worktree.branch === undefined ? {} : { branch: worktree.branch }),
        confirmed: true,
        delete_branch: deleteBranch,
      },
      "remove_worktree_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "remove_worktree failed");
    return response.result;
  }

  async readSessionHistory(slotId: string, sessionId: string,
    query: Pick<Extract<ControlRequest, { type: "read_session_history" }>, "anchor_seq" | "cursor" | "checkpoint"> = {},
    signal?: AbortSignal): Promise<SessionHistoryPage> {
    const response = await this.send(
      {
        type: "read_session_history",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        slot_id: assertUuid(slotId, "slotId"),
        session_id: assertUuid(sessionId, "sessionId"),
        anchor_seq: query.anchor_seq, cursor: query.cursor, checkpoint: query.checkpoint,
      },
      "read_session_history_result", signal,
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "read_session_history failed");
    return response.result;
  }

  async verifySessionHistory(slotId: string, sessionId: string, checkpoint: HistoryCheckpoint,
    snapshotId?: string, signal?: AbortSignal): Promise<SessionHistoryVerification> {
    const started = performance.now();
    const response = await this.send({
      type: "verify_session_history", control_version: CONTROL_VERSION,
      request_id: newToken("request"), channel_id: this.channelIdValue,
      slot_id: assertUuid(slotId, "slotId"), session_id: assertUuid(sessionId, "sessionId"),
      checkpoint, snapshot_id: snapshotId,
    }, "verify_session_history_result", signal);
    if (response.status === "error") throw new ControlResponseError(response.error.code, "verify_session_history failed");
    // 带宽受限时回执可能到达即过期，不能从收到响应时才开始计时。
    const remaining = response.result.valid_for_ms - Math.ceil(performance.now() - started);
    if (remaining <= 0 || this.closed || this.relay.state !== "open") throw new ControlClientError("stale", "history verification expired");
    return { ...response.result, valid_for_ms: remaining };
  }

  async sessionResource(slotId: string, sessionId: string, frame: SessionResourceRequest): Promise<SessionResourceFrame | undefined> {
    const response = await this.send({
      type: "session_resource", control_version: CONTROL_VERSION,
      request_id: newToken("request"), channel_id: frame.type.startsWith("file_") ? this.fileChannelId : this.channelIdValue,
      slot_id: assertUuid(slotId, "slotId"), session_id: assertUuid(sessionId, "sessionId"), frame,
    }, "session_resource_result");
    if (response.status === "error") throw new ControlResponseError(response.error.code, "session_resource failed");
    return response.result.frame;
  }

  /** 一次二进制块请求；重试和重开由读取任务发起。 */
  async sendFile(slotId: string, sessionId: string, transferId: string, offset: number, length: number, signal: AbortSignal): Promise<Uint8Array> {
    if (this.closed || this.relay.state !== "open") throw new FileTransferError("disconnected");
    if (!this.reads) throw new FileTransferError("unsupported");
    if (![slotId, sessionId, this.controlRuntimeId].every(value => uuidSchema.safeParse(value).success)
      || !identitySchema.safeParse(this.deviceId).success) throw new FileTransferError("invalid_message");
    return this.reads.read({ type: "read", protocol_version: CONTROL_VERSION, id: newToken("read"),
      channel_id: this.fileChannelId, slot_id: slotId, session_id: sessionId, transfer_id: transferId, offset, length }, signal);
  }

  /** 仅按认证路由和通道分流；调用方继续绑定槽位、会话与当前详情订阅。 */
  onSessionResource(listener: (event: SessionResourceEvent) => void): () => void {
    if (this.closed) throw new ControlClientError("closed", "control client is closed");
    this.resourceListeners.add(listener);
    return () => { this.resourceListeners.delete(listener); };
  }

  async startSlot(projectId: string, requestId: string, worktreeId?: string, selection?: import("@pi-air/protocol/control").StartModelOptions): Promise<OperationResult> {
    const response = await this.send(
      {
        type: "start_slot", ...selection,
        control_version: CONTROL_VERSION,
        request_id: assertToken(requestId, "requestId"),
        channel_id: this.channelIdValue,
        project_id: assertUuid(projectId, "projectId"),
        ...(worktreeId === undefined ? {} : { worktree_id: worktreeId }),
      },
      "start_slot_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "start_slot failed");
    return response.result;
  }

  async resumeSlot(slotId: string, sessionId: string, requestId: string): Promise<OperationResult> {
    const response = await this.send(
      {
        type: "resume_slot",
        control_version: CONTROL_VERSION,
        request_id: assertToken(requestId, "requestId"),
        channel_id: this.channelIdValue,
        slot_id: assertUuid(slotId, "slotId"),
        session_id: assertUuid(sessionId, "sessionId"),
      },
      "resume_slot_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "resume_slot failed");
    return response.result;
  }

  async stopSlot(slotId: string, runtimeInstanceId: string): Promise<SlotSummary> {
    const response = await this.send(
      {
        type: "stop_slot",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        slot_id: assertUuid(slotId, "slotId"),
        runtime_instance_id: assertUuid(runtimeInstanceId, "runtimeInstanceId"),
      },
      "stop_slot_result",
    );
    if (response.status === "error") throw new ControlResponseError(response.error.code, "stop_slot failed");
    return response.result;
  }

  /** 只读查询：targetRequestId 是原 start/resume 的稳定请求 ID。 */
  async getOperationResult(targetRequestId: string): Promise<OperationResult> {
    const response = await this.send(
      {
        type: "get_operation_result",
        control_version: CONTROL_VERSION,
        request_id: newToken("request"),
        channel_id: this.channelIdValue,
        target_request_id: assertToken(targetRequestId, "targetRequestId"),
      },
      "get_operation_result_result",
    );
    if (response.status === "error") {
      throw new ControlResponseError(response.error.code, "get_operation_result failed");
    }
    return response.result;
  }

  /**
   * 先登记 pending 再发送；失败、超时或关闭时清理并拒绝。
   * 任何一次发送都只对应调用者给出的请求 ID，不在此处重试。
   */
  private send<T extends ResponseType>(
    request: ControlRequest,
    expectedType: T,
    signal?: AbortSignal,
  ): Promise<Extract<ControlResponse, { type: T }>> {
    if (signal?.aborted) throw new ControlClientError("cancelled", "control request cancelled");
    if (this.closed) throw new ControlClientError("closed", "control client is closed");
    if (this.relay.state !== "open") throw new ControlClientError("offline", "relay is not open");
    if (this.pending.size >= MAX_PENDING_CONTROL_REQUESTS) {
      throw new ControlClientError("busy", `control client already has ${MAX_PENDING_CONTROL_REQUESTS} pending requests`);
    }
    if (this.pending.has(request.request_id)) {
      throw new ControlClientError("busy", "request id is already pending");
    }
    assertIdentity(this.deviceId, "deviceId");
    assertUuid(this.controlRuntimeId, "controlRuntimeId");
    let ct: string;
    try {
      ct = encodeControlRequest(request);
    } catch (error) {
      throw new ControlClientError("invalid", "control request could not be encoded", { cause: error });
    }
    if (request.type === "session_resource" && !controlRequestFitsRelayFrame(request)) {
      throw new ControlClientError("invalid", "resource request exceeds the relay frame budget");
    }

    const timeoutMs = request.type === "session_resource" && request.frame.type === "file_digest"
      ? FILE_DIGEST_TIMEOUT_MS : this.timeoutMs ?? CONTROL_TIMEOUTS[request.type] ?? DEFAULT_CONTROL_TIMEOUT_MS;
    const abort = () => {
      const pending = this.pending.get(request.request_id);
      if (pending?.request !== request) return;
      this.pending.delete(request.request_id);
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new ControlClientError("cancelled", "control request cancelled"));
    };
    return new Promise<Extract<ControlResponse, { type: T }>>((resolve, reject) => {
      const pending: PendingRequest = {
        request,
        expectedType,
        // 结算前已核对 response.type 等于 expectedType，这里的收窄是安全的。
        resolve: (response) => resolve(response as Extract<ControlResponse, { type: T }>),
        reject,
        timer: null,
      };
      pending.timer = setTimeout(() => {
        if (this.pending.get(request.request_id) !== pending) return;
        this.pending.delete(request.request_id);
        pending.timer = null;
        reject(new ControlClientError("timeout", `${expectedType} timed out`));
      }, timeoutMs);
      this.pending.set(request.request_id, pending);
      signal?.addEventListener("abort", abort, { once: true });

      let accepted = false;
      try {
        accepted = this.relay.sendRoute({
          type: "route",
          device_id: this.deviceId,
          purpose: "control",
          target: { kind: "control", control_runtime_id: this.controlRuntimeId },
          route_id: newToken("route"),
          traffic_class: "control",
          ct,
        });
      } catch {
        accepted = false;
      }
      if (accepted) return;
      this.pending.delete(request.request_id);
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.timer = null;
      reject(new ControlClientError("offline", "control route was refused by the relay"));
    }).finally(() => signal?.removeEventListener("abort", abort));
  }

  private handleRoute(route: RouteToOwner): void {
    // 只处理本设备控制代次的 control 路由；其余目的、目标和 Owner 一律丢弃。
    if (this.closed || this.relay.state !== "open" || route.purpose !== "control" || route.target.kind !== "control") return;
    if (route.device_id !== this.deviceId) return;
    if (route.target.control_runtime_id !== this.controlRuntimeId) return;
    if (route.target_owner_id !== this.relay.ownerId) return;

    let response: ControlResponse;
    try {
      response = decodeControlResponse(route.ct);
    } catch {
      if (this.onPinsChanged || this.quotaSubscriptions.size > 0 || this.resourceListeners.size > 0 || this.completionListeners.size > 0) {
        this.handleEvent(route.ct);
      }
      return;
    }
    const pending = this.pending.get(response.in_reply_to);
    if (pending === undefined) return;
    if (response.type !== pending.expectedType) return;
    const expected = {
      device_id: this.deviceId,
      control_runtime_id: this.controlRuntimeId,
      channel_id: pending.request.channel_id,
      request_id: pending.request.request_id,
    };
    const actual = {
      device_id: route.device_id,
      control_runtime_id: route.target.control_runtime_id,
      channel_id: response.target_channel_id,
      request_id: response.in_reply_to,
    };
    if (!matchesControlResponse(expected, actual, response) || !matchesTarget(pending.request, response)) return;

    this.pending.delete(pending.request.request_id);
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = null;
    pending.resolve(response);
  }

  private handleEvent(ct: string): void {
    let event: ControlEvent;
    try {
      event = decodeControlEvent(ct);
    } catch {
      return;
    }
    if (event.type === "session_pins_changed") {
      if (event.except_channel_id !== this.channelIdValue) this.onPinsChanged?.();
      return;
    }
    if (event.type === "completions_changed") {
      for (const listener of this.completionListeners) listener(event.revision);
      return;
    }
    if (event.target_channel_id !== this.channelIdValue) return;
    if (event.type === "provider_quota") {
      for (const subscription of this.quotaSubscriptions) subscription.receive(event);
    } else {
      for (const listener of this.resourceListeners) listener(event);
    }
  }

  private handleState(state: string): void {
    if (this.closed) return;
    if (state === "open") {
      for (const subscription of this.quotaSubscriptions) subscription.connect();
      return;
    }
    // 传输离开 open 后，等待中的绑定已失去意义；不自动重发单次业务请求。
    this.reads?.reset();
    this.failPending("stale", `relay left open state (${state})`);
    for (const subscription of this.quotaSubscriptions) subscription.disconnect();
  }

  private failPending(code: string, message: string): void {
    if (this.pending.size === 0) return;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.timer = null;
      entry.reject(new ControlClientError(code, message));
    }
  }
}
