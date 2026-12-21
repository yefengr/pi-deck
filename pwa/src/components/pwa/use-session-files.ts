import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { decodeBase64, encodeBase64 } from "@/lib/pi-deck/encoding";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import type { FileTransferController } from "@/lib/pwa/file-transfer";
import { SessionResourceTransport, type SessionResourceTarget } from "@/lib/pwa/session-resource-transport";
import type { ToolDetailsConnection, ToolDetailsController } from "@/lib/pwa/tool-details";
import { usePublishedFiles } from "@/lib/pwa/use-published-files";
import { publishedFilesView } from "./published-files-bridge";

export type { SessionResourceTarget } from "@/lib/pwa/session-resource-transport";

type Pairing = Pick<PwaDeviceRecord, "deviceId" | "pairedAt">;
type ResourceIdentity = Pick<SessionResourceTarget, "deviceId" | "endpointId" | "sessionId">;
type CacheIdentity = ResourceIdentity & { ownerId: string; pairedAt: string };
type Selection = { identity: CacheIdentity; client: SessionResourceTarget["client"] };
type Binding = { selection: Selection; transport: SessionResourceTransport };
type Options = {
  target: SessionResourceTarget | null;
  ownerId: string | null;
  devices: readonly Pairing[];
  setReading: (reading: boolean) => void;
  toolDetailsController: ToolDetailsController;
};

function sameSession(a: ResourceIdentity, b: ResourceIdentity): boolean {
  return a.deviceId === b.deviceId && a.endpointId === b.endpointId && a.sessionId === b.sessionId;
}

function isAuthorized(identity: CacheIdentity, ownerId: string | null, devices: readonly Pairing[]): boolean {
  return identity.ownerId === ownerId
    && devices.some(device => device.deviceId === identity.deviceId && device.pairedAt === identity.pairedAt);
}

async function resolveOwner(ownerId: string) {
  // 与 Host 的 senderRef(owner) 相同，沿用已写入的原件地址；工具缓存沿用 URL-safe Owner。
  const ownerKey = encodeBase64(decodeBase64(ownerId, "standard"), "url");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ownerId));
  const selfSenderRef = [...new Uint8Array(digest).subarray(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return { ownerId, ownerKey, selfSenderRef };
}

type Owner = Awaited<ReturnType<typeof resolveOwner>>;

/** 管理传输绑定；文件内容与快照仍由 FileTransferController 持有。 */
class ResourceConnection {
  readonly readyRef = { current: false };
  private readonly listeners = new Set<() => void>();
  private candidate?: Binding;
  private connected: Binding | null = null;
  private cached?: CacheIdentity;
  private targetScope: ResourceIdentity | null = null;
  private blockedBranch?: ResourceIdentity;
  private mountGeneration = 0;
  private readonly reading = { tools: false, files: false };

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly snapshot = () => this.connected;
  get cacheIdentity() { return this.cached; }

  isReady(binding: Binding): boolean {
    return this.readyRef.current && this.connected === binding;
  }

  update(selection: Selection | null, scope: ResourceIdentity | null, owner: Owner | undefined, ownerId: string | null,
    devices: readonly Pairing[], files: FileTransferController, tools: ToolDetailsController): void {
    this.targetScope = scope;
    if (this.cached && (!isAuthorized(this.cached, ownerId, devices) || scope && !sameSession(this.cached, scope))) {
      this.detach(files, tools, true);
    } else if (this.connected && this.connected.selection !== selection) {
      this.detach(files, tools, false);
    }
    if (this.candidate?.selection !== selection) this.candidate = undefined;
    if (this.blockedBranch) {
      if (scope && sameSession(this.blockedBranch, scope)) return;
      // 父入口撤下未核实的目标；重新提供目标即表示已核实，不比较两次叶 ID。
      this.blockedBranch = undefined;
    }
    if (!selection || !owner || owner.ownerId !== selection.identity.ownerId || this.connected) return;
    const { identity, client } = selection;
    const binding = this.candidate ??= { selection, transport: new SessionResourceTransport(client, identity.endpointId, identity.sessionId) };
    const { transport } = binding;
    if (!transport.connect(frame => tools.receive(frame), () => {
      if (this.connected === binding) this.detach(files, tools, true);
    })) return;
    files.connect({ deviceId: identity.deviceId, endpointId: identity.endpointId, sessionId: identity.sessionId,
      selfSenderRef: owner.selfSenderRef, channelId: transport.channelId }, transport.sendFile, identity.pairedAt);
    this.cached = identity;
    this.connected = binding;
    this.readyRef.current = true;
    this.notify();
  }

  invalidateBranch(scope: ResourceIdentity, files: FileTransferController, tools: ToolDetailsController): void {
    const current = this.cached ?? this.candidate?.selection.identity;
    if (!current || !sameSession(current, scope)) return;
    // 若目标已经撤下，不等待第二次空目标提交。
    this.blockedBranch = this.targetScope && sameSession(this.targetScope, scope) ? current : undefined;
    this.candidate = undefined;
    this.detach(files, tools, true);
  }

  mount(files: FileTransferController, tools: ToolDetailsController): () => void {
    const generation = ++this.mountGeneration;
    const pageHide = () => this.detach(files, tools, false);
    window.addEventListener("pagehide", pageHide);
    return () => {
      window.removeEventListener("pagehide", pageHide);
      this.detach(files, tools, false);
      // StrictMode 重放不应永久 dispose 仍被复用的 controller。
      queueMicrotask(() => { if (this.mountGeneration === generation) files.dispose(); });
    };
  }

  setReading(source: keyof ResourceConnection["reading"], reading: boolean): boolean {
    this.reading[source] = reading;
    return this.reading.tools || this.reading.files;
  }

  private detach(files: FileTransferController, tools: ToolDetailsController, reset: boolean): void {
    const previous = this.connected;
    this.readyRef.current = false;
    this.connected = null;
    tools.disconnect();
    if (reset) {
      this.cached = undefined;
      files.reset();
    } else files.disconnect();
    previous?.transport.disconnect();
    if (previous) this.notify();
  }

  private notify(): void { for (const listener of this.listeners) listener(); }
}

/** 资源只绑定已核实的 Control 会话；普通叶推进和 Worker 换代均不重建传输。 */
export function useSessionFiles({ target, ownerId, devices, setReading, toolDetailsController }: Options) {
  const { controller, state } = usePublishedFiles();
  const [resources] = useState(() => new ResourceConnection());
  const connected = useSyncExternalStore(resources.subscribe, resources.snapshot, resources.snapshot);
  const [owner, setOwner] = useState<Owner>();
  const client = target?.client;
  const deviceId = target?.deviceId;
  const endpointId = target?.endpointId;
  const sessionId = target?.sessionId;
  const leafId = target?.leafId ?? null;
  const pairedAt = devices.find(device => device.deviceId === deviceId)?.pairedAt;
  const scope = useMemo(() => deviceId && endpointId && sessionId ? { deviceId, endpointId, sessionId } : null, [deviceId, endpointId, sessionId]);
  const selection = useMemo(() => client && scope && ownerId && pairedAt ? { client, identity: { ...scope, ownerId, pairedAt } } : null,
    [client, scope, ownerId, pairedAt]);

  useEffect(() => {
    if (!ownerId) return;
    let valid = true;
    void resolveOwner(ownerId).then(resolved => { if (valid) setOwner(resolved); }).catch(() => undefined);
    return () => { valid = false; };
  }, [ownerId]);

  useLayoutEffect(() => {
    resources.update(selection, scope, owner, ownerId, devices, controller, toolDetailsController);
  }, [resources, selection, scope, owner, ownerId, devices, controller, toolDetailsController]);
  useLayoutEffect(() => resources.mount(controller, toolDetailsController), [resources, controller, toolDetailsController]);

  // 父入口收到真正换支时同步撤下旧绑定，不能等下一次渲染。
  const invalidateResourceBranch = useCallback((scope: ResourceIdentity) => {
    resources.invalidateBranch(scope, controller, toolDetailsController);
  }, [resources, controller, toolDetailsController]);
  const ready = connected !== null && connected.selection === selection;
  const toolConnection = useCallback((): ToolDetailsConnection | null => {
    if (!ready || !owner || !resources.isReady(connected)) return null;
    const { transport, selection: { identity } } = connected;
    return { generation: transport.generation, channelId: transport.channelId, sessionId: identity.sessionId, leafId,
      scope: { ownerId: owner.ownerKey, deviceId: identity.deviceId, endpointId: identity.endpointId, sessionId: identity.sessionId }, send: transport.sendTool };
  }, [ready, owner, resources, connected, leafId]);
  const onToolReading = useCallback((reading: boolean) => setReading(resources.setReading("tools", reading)), [resources, setReading]);
  const onFileReading = useCallback((reading: boolean) => setReading(resources.setReading("files", reading)), [resources, setReading]);
  const view = useMemo(() => publishedFilesView(controller, state, ready,
    () => ready && resources.isReady(connected), onFileReading, () => {
      const current = resources.cacheIdentity;
      return !!current && controller.snapshot().scopeToken === state.scopeToken && isAuthorized(current, ownerId, devices)
        && (!scope || sameSession(current, scope));
    }), [controller, state, ready, resources, connected, onFileReading, ownerId, devices, scope]);
  return { controller, readyRef: resources.readyRef, view, onToolReading, toolConnection, invalidateResourceBranch };
}
