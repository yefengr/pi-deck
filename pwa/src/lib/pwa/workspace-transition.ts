import type { WorkspaceSwitchFrame } from "@pi-deck/protocol/session";
import { getMessages } from "@/lib/i18n";
import { attachmentTargetKey, type AttachmentComposer } from "./attachment-composer";
import type { OperationNotificationController } from "./operation-notifications";
import { handoffDraftText, type SessionDraftHandoff } from "./session-draft-handoff";
import { sessionDraftKey } from "./session-draft-key";
import type { TimelineScope } from "./timeline-runtime";

type TransitionTarget = Pick<TimelineScope, "deviceId" | "endpointId" | "runtimeInstanceId"> & { sessionId?: string };
function matchesSource(source: TimelineScope, target: TransitionTarget) {
  return source.deviceId === target.deviceId && source.endpointId === target.endpointId && source.runtimeInstanceId === target.runtimeInstanceId
    && (target.sessionId === undefined || source.sessionId === target.sessionId);
}

type Completed = Extract<WorkspaceSwitchFrame, { status: "completed" }>;
type Receipt = {
  source: TimelineScope;
  frame: Completed;
  draft?: { handoff: SessionDraftHandoff; targetVersion: number; targetRevision: number };
  kept?: boolean;
  confirmed?: boolean;
};
type Drafts = Readonly<Record<string, string>>;
const key = (scope: TimelineScope) => sessionDraftKey(scope.deviceId, scope.endpointId, scope.sessionId);

/** 只跟踪当前页面的一次真实换代。completed 不是握手，也不能用来投递或重放任何命令。 */
export class WorkspaceTransition {
  private started?: { source: TimelineScope; id: string };
  private receipt?: Receipt;

  constructor(private readonly ui: {
    busy(value: boolean): void;
    notify: OperationNotificationController["notify"];
  }) {}

  blocks(target: TransitionTarget) {
    return !!this.started && matchesSource(this.started.source, target);
  }

  disconnect(preserveReplacement = false) {
    if (preserveReplacement && this.receipt && !this.receipt.confirmed) return;
    this.receipt = undefined;
    this.started = undefined;
    this.ui.busy(false);
  }

  receive(frame: WorkspaceSwitchFrame, endpoint: TransitionTarget, scope: TimelineScope | null, files: AttachmentComposer,
    drafts: Drafts, versions: ReadonlyMap<string, number>) {
    const receipt = this.receipt;
    if (frame.status === "completed" && frame.continuation) {
      // 续跑可能早于新握手，也可能晚于它。它不能单独发起换代。
      if (!receipt || !matchesSource(receipt.source, endpoint) || receipt.frame.operation_id !== frame.operation_id ||
          receipt.frame.session_id !== frame.session_id || receipt.frame.target_session_id !== frame.target_session_id ||
          receipt.frame.continuation === frame.continuation || receipt.frame.continuation === "failed") return;
      receipt.frame = frame;
      if (receipt.confirmed) this.report(receipt);
      return;
    }
    if (!scope || !matchesSource(scope, endpoint) || scope.sessionId !== frame.session_id ||
        (frame.status === "completed" && frame.target_session_id === scope.sessionId) ||
        (this.started && this.started.id !== frame.operation_id) || (receipt && !receipt.confirmed)) return;
    this.receipt = undefined;
    if (frame.status === "failed") {
      this.disconnect();
      const t = getMessages().workspace;
      this.ui.notify(`${frame.created ? t.createdOnly : t.switchFailed} ${t.failure[frame.code]}`, { kind: "info", sessionScoped: true });
      return;
    }
    this.started = { source: scope, id: frame.operation_id };
    this.ui.busy(true);
    if (frame.status === "started") return;
    // 其他订阅者只收到完成帧。此时源仍连接，须在 disconnect / cancelIntent 之前检查批次。
    const next: Receipt = { source: scope, frame };
    this.receipt = next;
    const sourceKey = key(scope);
    const text = drafts[sourceKey] ?? "";
    const attachments = files.captureIdleDraft();
    if (attachments === "missing-files") { next.kept = true; return; }
    if (!attachments || attachments.target !== attachmentTargetKey(scope) ||
        (!text && !files.snapshot().items.length)) return;
    const target = { ...scope, sessionId: frame.target_session_id };
    next.draft = { handoff: { sourceKey, text, version: versions.get(sourceKey) ?? 0, attachments },
      targetVersion: versions.get(key(target)) ?? 0, targetRevision: files.revisionForScope(target) };
  }

  ready(scope: TimelineScope, previous: string | undefined, files: AttachmentComposer,
    drafts: Drafts, versions: ReadonlyMap<string, number>, commit: (value: Drafts) => void) {
    const receipt = this.receipt;
    if (!receipt || receipt.confirmed || previous !== receipt.source.sessionId || receipt.frame.target_session_id !== scope.sessionId ||
        receipt.source.selfSenderRef !== scope.selfSenderRef || !matchesSource(receipt.source, { ...scope, sessionId: previous })) {
      this.disconnect();
      return false;
    }
    this.started = undefined;
    this.ui.busy(false);
    receipt.confirmed = true;
    const draft = receipt.draft;
    delete receipt.draft;
    if (draft) {
      const targetKey = key(scope);
      const moved = handoffDraftText(drafts, draft.handoff, targetKey, versions.get(draft.handoff.sourceKey) ?? 0,
        { current: versions.get(targetKey) ?? 0, expected: draft.targetVersion });
      // 两项预检及提交不跨异步边界，任一冲突时都保留双方整份草稿。
      if (moved && files.handoffIdleDraft(draft.handoff.attachments, { scope, revision: draft.targetRevision })) commit(moved);
      else receipt.kept = true;
    }
    this.report(receipt);
    return true;
  }

  private report({ frame, kept }: Receipt) {
    const t = getMessages().workspace;
    const continuation = frame.continuation === "failed" ? t.continuationFailed : frame.continuation && t.continued;
    const message = [t.entered(frame.workspace_name), continuation, kept && t.draftKept].filter(Boolean).join(" ");
    this.ui.notify(message, { sessionScoped: true, kind: kept || frame.continuation === "failed" ? "info" : "success" });
  }
}
