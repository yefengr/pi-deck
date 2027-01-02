import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { isDeepStrictEqual } from 'node:util';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { CONTROL_VERSION, RESOURCE_CHUNK_BYTES, controlEventFitsRelayFrame,
  type SessionResourceEvent, type SessionResourceRequest } from '@pi-air/protocol/control';
import { MAX_TOOL_PREVIEW_BYTES, boundedJsonByteLength, toolDetailsContentSchema } from '@pi-air/protocol/session';
import type { FileScope } from '../worker/files/reader.js';
import { MarkerSchemaV2, scanTargetAfterMarker, TIMELINE_MARKER_NAME } from '../worker/timeline/marker.js';
import type { TimelineRuntime } from '../worker/timeline/runtime.js';
import { ToolDetailService } from '../worker/timeline/tool_detail_service.js';
import { sessionToolDetails, type DetailResult } from '../worker/timeline/tool_detail_source.js';
import { nativeToolCalls } from '../worker/timeline/tool_lifecycle.js';
import type { ControlContext } from './control.js';
import type { QuotaPush } from './provider-quota-subscriptions.js';
import { checkResourceScope, ResourceBranch } from './resource-authorization.js';
import { AirError } from './store-types.js';

const PREVIEW_INTERVAL_MS = 250;
type Open = Extract<SessionResourceRequest, { type: 'tool_details_open' }>;
type DetailRequest = Extract<SessionResourceRequest, { type: 'tool_details_open' | 'tool_details_close' | 'ping' }>;
type Frame = SessionResourceEvent['frame'];
type Entry = { scope: FileScope; request: Open; service: ToolDetailService };
type Evidence = { result: DetailResult } | { pending: true; tool?: string };
const missing = (): Evidence => ({ result: { code: 'not_found', terminal: true } });

/** 正式详情须匹配投影中的组、调用与正式结果；预览只承认本分支的调用或仍在生成的 assistant marker。 */
function evidence(manager: SessionManager, timeline: TimelineRuntime, request: Open): Evidence {
  const branch = manager.getBranch();
  if (request.leaf_id !== null && !branch.some(entry => entry.id === request.leaf_id)) return missing();
  const ref = request.tool_ref;
  const events = timeline.recover(manager);
  const results = events.filter(event => event.kind === 'tool' && 'tool_ref' in event && isDeepStrictEqual(event.tool_ref, ref));
  if (results.length) {
    const event = results[0];
    if (results.length !== 1 || event.kind !== 'tool' || event.group_id !== request.group_id) return missing();
    const result = sessionToolDetails(manager, ref);
    return { result: 'content' in result ? result : { ...result, terminal: true } };
  }
  const index = branch.findIndex(entry => entry.id === ref.call_entry_id);
  let entry = branch[index];
  if (!entry) return missing();
  if (entry.type === 'custom' && entry.customType === TIMELINE_MARKER_NAME) {
    const marker = MarkerSchemaV2.safeParse(entry.data).data;
    if (marker?.kind !== 'assistant' || marker.group_id !== request.group_id) return missing();
    const target = scanTargetAfterMarker(branch, index, 'assistant');
    if (target.status === 'waiting') return { pending: true };
    if (target.status !== 'matched') return missing();
    entry = target.entry;
  } else if (!events.some(event => event.kind === 'assistant' && event.event_id === entry.id && event.group_id === request.group_id)) {
    return missing();
  }
  if (entry.type !== 'message' || entry.message.role !== 'assistant') return missing();
  const calls = nativeToolCalls(entry.message.content).filter(call => call.id === ref.tool_call_id);
  return calls.length === 1 ? { pending: true, tool: calls[0].tool } : missing();
}

function preview(proof: Evidence, request: Open, detail?: DetailResult): DetailResult {
  if ('result' in proof) return proof.result;
  const unavailable = { code: 'unavailable' as const, terminal: true };
  if (!detail) return unavailable;
  if (!('content' in detail)) return detail;
  if (boundedJsonByteLength(detail.content, MAX_TOOL_PREVIEW_BYTES) === null) return unavailable;
  const content = toolDetailsContentSchema.safeParse(detail.content).data;
  if (content?.source !== 'preview' || !isDeepStrictEqual(content.tool_ref, request.tool_ref) ||
      (proof.tool && proof.tool !== content.tool)) return unavailable;
  return { content };
}

/** 每条 Relay 控制代独立管理详情；跨槽位、跨设备及其他 Owner 的同名通道互不影响。 */
export class ResourceDetails {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly ctx: ControlContext, private readonly signal: AbortSignal) {}

  handle(scope: FileScope, frame: DetailRequest, push?: QuotaPush) {
    const key = JSON.stringify([scope.deviceId, scope.aclRevision, scope.ownerId, scope.channelId,
      scope.projectId, scope.slotId, scope.sessionId]);
    const current = this.entries.get(key);
    switch (frame.type) {
      case 'tool_details_open':
        if (!push) throw new AirError('runtime_error');
        if (current?.request.id === frame.id) {
          if (!isDeepStrictEqual(current.request, frame)) throw new AirError('request_conflict');
          return;
        }
        current?.service.dispose();
        this.open(key, scope, frame, push);
        return;
      case 'tool_details_close':
        if (current?.request.leaf_id === frame.leaf_id) current.service.close(scope.channelId, frame.subscription_id);
        return;
      case 'ping':
        // PWA 的续租 ID 以本次 open ID 加冒号开头；迟到的旧 ping 不能替新订阅续租。
        if (!current || current.request.leaf_id !== frame.leaf_id || !frame.id.startsWith(`${current.request.id}:`)) {
          throw new AirError('stale');
        }
        current.service.renew(scope.channelId);
        return { protocol_version: WIRE_SESSION_VERSION, type: 'pong' as const, target_channel_id: scope.channelId, in_reply_to: frame.id };
    }
  }

  private open(key: string, scope: FileScope, request: Open, push: QuotaPush): void {
    const stop = new AbortController();
    const signal = AbortSignal.any([this.signal, stop.signal]);
    const branch = new ResourceBranch(this.ctx, scope, signal, (manager, timeline) => evidence(manager, timeline, request));
    const tool = { groupId: request.group_id, ref: request.tool_ref };
    let last: DetailResult | undefined;
    const current = () => {
      if (this.entries.get(key) !== entry) return false;
      try { checkResourceScope(this.ctx, scope, signal); return true; } catch { return false; }
    };
    const close = () => {
      stop.abort();
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
    const emit = async (frame: Frame) => {
      if (!current() || frame.in_reply_to !== request.id || frame.target_channel_id !== scope.channelId ||
          frame.session_id !== scope.sessionId || frame.group_id !== request.group_id || frame.leaf_id !== request.leaf_id ||
          !isDeepStrictEqual(frame.tool_ref, request.tool_ref)) return false;
      if (frame.type === 'tool_details_chunk' && frame.index > 0) {
        // ACK 等待期间可换支、撤回或更换实例；不可让旧快照的剩余块越过新的授权边界。
        const { value } = await branch.read();
        if (!current() || ('result' in value && !isDeepStrictEqual(value.result, last))) return false;
      }
      const event: SessionResourceEvent = { type: 'session_resource_event', control_version: CONTROL_VERSION,
        target_channel_id: scope.channelId, slot_id: scope.slotId, session_id: scope.sessionId, frame };
      return controlEventFitsRelayFrame(event) && current() && await push(event);
    };
    const service = new ToolDetailService({
      chunkBytes: RESOURCE_CHUNK_BYTES,
      watch: changed => {
        const timer = setInterval(changed, PREVIEW_INTERVAL_MS).unref();
        return () => { clearInterval(timer); close(); };
      },
      details: async () => {
        let result: DetailResult;
        try {
          const { value, live } = await branch.read(tool);
          result = preview(value, request, live?.detail);
        } catch { result = { code: 'unavailable', terminal: true }; }
        if (isDeepStrictEqual(result, last)) return;
        last = result;
        return result;
      },
    }, current, emit);
    const entry: Entry = { scope, request, service };
    this.entries.set(key, entry);
    // 建立后立即确认，初始快照也只走事件与 ACK；大结果不会占用控制请求直至最后一片。
    void service.open(request, emit).then(async error => {
      if (!error) return;
      try { await emit(error); } finally { close(); }
    }).catch(() => { service.dispose(); close(); });
  }

  closeWhere(matches: (scope: FileScope) => boolean): void {
    for (const [key, entry] of this.entries) {
      if (!matches(entry.scope)) continue;
      this.entries.delete(key);
      entry.service.dispose();
    }
  }

  dispose(): void { this.closeWhere(() => true); }
}
