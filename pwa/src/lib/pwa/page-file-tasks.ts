import { FileMemoryPool } from "./file-transfer-cache";
import { FileTransferController } from "./file-transfer";
import { SessionResourceTransport, type SessionResourceTarget } from "./session-resource-transport";
import { sweepTemporaryFiles } from "./file-storage";
import { watchDraftIdentityRemoval } from "./draft-storage";
import type { UnifiedSessions } from "./use-unified-sessions";

type Scope = Pick<SessionResourceTarget, "deviceId" | "endpointId" | "sessionId">;
export type FileIdentity = Scope & { pairedAt: string; ownerId: string };
type Entry = {
  identity: FileIdentity; files: FileTransferController; selfSenderRef: string;
  client?: SessionResourceTarget["client"]; transport?: SessionResourceTransport; unsubscribe: () => void;
  backgroundKey?: string;
};
export type Discovery = Pick<UnifiedSessions, "getControlClient" | "deviceReads">;
const keyOf = (scope: Scope) => JSON.stringify([scope.deviceId, scope.endpointId, scope.sessionId]);
const sameOwner = (entry: Entry, next: FileIdentity) => entry.identity.ownerId === next.ownerId && entry.identity.pairedAt === next.pairedAt;

/** 工具订阅跟随当前视图；文件只由配对和来源拥有。后台不订阅工具事件。 */
export class PageFileTasks {
  readonly pool = new FileMemoryPool();
  private readonly entries = new Map<string, Entry>();
  private selected?: FileTransferController;
  private generation = 0;
  private readonly listeners = new Set<() => void>();
  private revision = 0;
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly snapshot = () => this.revision;
  private notify() { this.revision++; for (const listener of this.listeners) listener(); }

  lookup(identity: FileIdentity) {
    const entry = this.entries.get(keyOf(identity));
    return entry && sameOwner(entry, identity) ? entry.files : undefined;
  }
  current(files: FileTransferController) { return this.selected === files; }
  get busy() { return [...this.entries.values()].some(entry => entry.files.protected); }
  protectedSessions() { return [...this.entries.values()].filter(entry => entry.files.protected).map(entry => entry.identity); }

  private remove(entry: Entry) {
    this.entries.delete(keyOf(entry.identity));
    if (entry.files === this.selected) this.selected = undefined;
    entry.unsubscribe();
    entry.files.reset();
    entry.transport?.disconnect();
    this.notify();
  }
  readonly forget = (device?: string) => {
    for (const entry of this.entries.values()) if (!device || entry.identity.deviceId === device) this.remove(entry);
  };
  invalidate(scope: Scope) {
    const entry = this.entries.get(keyOf(scope));
    if (entry) this.remove(entry);
  }

  mount() {
    const generation = ++this.generation;
    void sweepTemporaryFiles().catch(() => undefined);
    const unwatch = watchDraftIdentityRemoval(this.forget);
    const leave = () => this.forget();
    window.addEventListener("pagehide", leave);
    return () => {
      unwatch();
      window.removeEventListener("pagehide", leave);
      queueMicrotask(() => { if (generation === this.generation) this.forget(); });
    };
  }

  update(files: FileTransferController, identity: FileIdentity | undefined, selfSenderRef: string | undefined,
    authorized: (identity: FileIdentity) => boolean, current: SessionResourceTarget["client"] | undefined,
    discovery: Discovery | undefined, invalidate: () => void) {
    // 发现与前台握手可能先后到达。失效和重新准入必须使用同一份判断，不能一边移除一边重新绑定旧目标。
    const allowed = (identity: FileIdentity) => {
      const read = discovery?.deviceReads.get(identity.deviceId);
      const slot = read?.slots.find(candidate => candidate.slot_id === identity.endpointId);
      return authorized(identity) && read?.slotError !== 'unauthorized' && read?.projectError !== 'unauthorized'
        && (!slot || slot.session_id === identity.sessionId && slot.state !== 'unknown');
    };
    this.selected = identity && allowed(identity) ? files : undefined;
    for (const entry of this.entries.values()) {
      const { deviceId } = entry.identity;
      if (!allowed(entry.identity)) {
        this.remove(entry);
        continue;
      }
      if (entry.files === files) { entry.backgroundKey = undefined; continue; }
      entry.files.leaveView();
      const { activeKey, files: states } = entry.files.snapshot();
      entry.backgroundKey ??= activeKey;
      if (!entry.files.protected) {
        // 在途完整读取切走后保留终态，归来前不再订阅；已逐出的结果不独占控制器。
        const result = entry.backgroundKey && states.get(entry.backgroundKey);
        if (result && (result.result || result.phase === 'error' && result.error !== 'cancelled')) {
          this.bind(entry, undefined, () => this.remove(entry));
        } else this.remove(entry);
        continue;
      }
      this.bind(entry, discovery?.getControlClient(deviceId) ?? undefined, () => this.remove(entry));
    }
    if (!identity || !selfSenderRef || this.selected !== files) return;
    const key = keyOf(identity);
    let entry = this.entries.get(key);
    if (!entry && current) {
      let guarded = files.protected;
      const unsubscribe = files.subscribe(() => {
        if (guarded === files.protected) return;
        guarded = files.protected;
        this.notify();
      });
      entry = { files, identity, selfSenderRef, unsubscribe };
      this.entries.set(key, entry);
    }
    if (entry && entry.files === files) this.bind(entry, current, invalidate);
  }

  private bind(entry: Entry, client: Entry["client"], invalidate: () => void) {
    if (entry.client === client && (!client || entry.transport?.active)) return;
    const { files, identity, selfSenderRef } = entry;
    if (entry.transport) {
      files.disconnect();
      entry.transport.disconnect();
      entry.transport = undefined;
    }
    entry.client = client;
    if (!client) return;
    const transport = entry.transport = new SessionResourceTransport(client, identity.endpointId, identity.sessionId);
    transport.connectFiles(() => {
      if (this.entries.get(keyOf(identity)) !== entry || entry.transport !== transport) return;
      if (entry.files === this.selected) invalidate();
      this.forget(identity.deviceId);
    });
    files.connect({ deviceId: identity.deviceId, endpointId: identity.endpointId, sessionId: identity.sessionId,
      channelId: transport.fileChannelId, selfSenderRef }, transport.sendFile, identity.pairedAt, transport.readBlock);
  }
}
