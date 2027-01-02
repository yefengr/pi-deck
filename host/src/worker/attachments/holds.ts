import { idSchema } from "@pi-air/protocol/session";
import { AttachmentStoreError, sameAttachmentScope, type AttachmentScope } from "./types.js";

// 回包可能丢失，不能靠页面主动 discard 兜底。重握手会先关闭再重开同一通道。
const DRAFT_LIFETIME_MS = 30 * 60_000;
const RECONNECT_GRACE_MS = 30_000;

type Draft = {
  scope: AttachmentScope;
  channelId: string;
  ids: Set<string>;
  expires: number;
  timer: NodeJS.Timeout;
  reconnect?: NodeJS.Timeout;
};

/** 仅索引当前上传租约内的原件。消息和回填各自持有引用，不改变原上传的授权范围。 */
export class AttachmentHolds {
  private readonly messages = new Map<string, readonly string[]>();
  private readonly drafts = new Set<Draft>();
  private readonly counts = new Map<string, { message: number; draft: number }>();

  constructor(private readonly limit: number, private readonly onRelease: (id: string, pendingDraft: boolean) => void) {}

  private add(id: string, kind: "message" | "draft"): void {
    const count = this.counts.get(id) ?? { message: 0, draft: 0 };
    count[kind]++;
    this.counts.set(id, count);
  }

  private remove(id: string, kind: "message" | "draft"): void {
    const count = this.counts.get(id)!;
    count[kind]--;
    if (count.message) return;
    if (!count.draft) this.counts.delete(id);
    this.onRelease(id, count.draft > 0);
  }

  protects(id: string): boolean { return this.counts.has(id); }

  ids(key: string): readonly string[] {
    const ids = this.messages.get(key);
    if (!ids) throw new AttachmentStoreError("not_found");
    return ids;
  }

  hold(key: string, scope: AttachmentScope, channelId: string, ids: readonly string[], reserve?: () => boolean): boolean {
    if (!idSchema.safeParse(key).success || this.messages.has(key)) throw new AttachmentStoreError("invalid_upload");
    if (this.messages.size >= this.limit) throw new AttachmentStoreError("busy", true);
    // 所有可能拒绝交接的校验完成后，再同步登记意图；日志失败仍保留原草稿的权限。
    if (reserve && !reserve()) return false;
    // 先整组接手再消费对应的回填引用，避免中途释放最后一个引用。
    this.messages.set(key, Object.freeze([...ids]));
    for (const id of ids) this.add(id, "message");
    for (const id of ids) {
      const draft = this.matching(scope, channelId, id).next().value;
      if (draft) this.drop(draft, id);
    }
    return true;
  }

  release(key: string): void {
    const ids = this.messages.get(key);
    if (!ids) return;
    this.messages.delete(key);
    for (const id of ids) this.remove(id, "message");
  }

  restore(key: string, scope: AttachmentScope, channelId: string): () => void {
    if (!idSchema.safeParse(channelId).success) throw new AttachmentStoreError("invalid_scope");
    if (this.drafts.size >= this.limit) throw new AttachmentStoreError("busy", true);
    const draft: Draft = {
      scope: { ...scope }, channelId, ids: new Set(this.ids(key)), expires: Date.now() + DRAFT_LIFETIME_MS,
      timer: setTimeout(() => this.drop(draft), DRAFT_LIFETIME_MS).unref(),
    };
    this.drafts.add(draft);
    for (const id of draft.ids) this.add(id, "draft");
    return () => this.drop(draft);
  }

  private drop(draft: Draft, onlyId?: string): void {
    for (const id of onlyId === undefined ? draft.ids : [onlyId]) {
      if (draft.ids.delete(id)) this.remove(id, "draft");
    }
    if (draft.ids.size) return;
    clearTimeout(draft.timer);
    clearTimeout(draft.reconnect);
    this.drafts.delete(draft);
  }

  private *matching(scope: AttachmentScope, channelId: string, id: string) {
    for (const draft of this.drafts) {
      if (draft.channelId === channelId && sameAttachmentScope(draft.scope, scope) &&
          draft.ids.has(id) && Date.now() < draft.expires) yield draft;
    }
  }

  granted(scope: AttachmentScope, channelId: string, id: string): boolean {
    return !this.matching(scope, channelId, id).next().done;
  }

  discard(scope: AttachmentScope, channelId: string, id: string): boolean {
    let released = false;
    for (const draft of this.matching(scope, channelId, id)) {
      this.drop(draft, id);
      released = true;
    }
    return released;
  }

  closeChannel(channelId: string, valid: (id: string, owner: string) => boolean): void {
    for (const draft of this.drafts) {
      if (draft.channelId !== channelId || draft.reconnect) continue;
      draft.reconnect = setTimeout(() => {
        if (!valid(channelId, draft.scope.ownerId)) this.drop(draft);
        draft.reconnect = undefined;
      }, RECONNECT_GRACE_MS).unref();
    }
  }

  revoke(owner: string): Set<string> {
    const released = new Set<string>();
    for (const draft of this.drafts) {
      if (draft.scope.ownerId !== owner) continue;
      for (const id of draft.ids) released.add(id);
      this.drop(draft);
    }
    return released;
  }

  clear(): void {
    for (const draft of this.drafts) this.drop(draft);
    this.messages.clear();
    this.counts.clear();
  }
}
