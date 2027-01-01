import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isPublishedAudioMime } from '@pi-air/protocol/session';
import { decodeBase64, encodeBase64 } from "@/lib/pi-air/encoding";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import { useAppUpdateGuard } from "@/lib/pwa/update-guard";
import { FileTransferController } from "@/lib/pwa/file-transfer";
import { fileKey, type FileSource } from "@/lib/pwa/file-source";
import type { MediaAccess, MediaGrant } from "@/lib/pwa/media-access";
import { videoHint } from "@/lib/pwa/video-preview";
import { SessionResourceTransport, type SessionResourceTarget } from "@/lib/pwa/session-resource-transport";
import type { ToolDetailsConnection, ToolDetailsController } from "@/lib/pwa/tool-details";
import { PageFileTasks, type Discovery } from "@/lib/pwa/page-file-tasks";
import { publishedFilesView } from "./published-files-bridge";
import { IMAGE_MIME } from "./media-delivery";

export type { SessionResourceTarget } from "@/lib/pwa/session-resource-transport";

type Pairing = Pick<PwaDeviceRecord, "deviceId" | "pairedAt">;
type ResourceIdentity = Pick<SessionResourceTarget, "deviceId" | "endpointId" | "sessionId">;
type CacheIdentity = ResourceIdentity & { ownerId: string; pairedAt: string };
type Selection = { identity: CacheIdentity; client: SessionResourceTarget["client"] };
type Binding = { selection: Selection; transport: SessionResourceTransport };
type MediaBinding = { access: MediaAccess; source?: object; client?: object; key?: string; reset?: object };
type Options = {
  target: SessionResourceTarget | null;
  discovery?: Discovery;
  workspaceVisible?: () => boolean;
  ownerId: string | null;
  devices: readonly Pairing[];
  setReading: (reading: boolean) => void;
  toolDetailsController: ToolDetailsController;
  media?: { access: MediaAccess; grant: MediaGrant | null; reset?: object; scope: ResourceIdentity | null };
};

function deliveryMedia(source?: FileSource, kind?: string): boolean {
  // 附件与正文引用即便指向图片或视频，也不属于交付媒体授权。
  return !!source && "publication_id" in source && (kind === "image" || kind === "video"
    || kind === 'audio' || isPublishedAudioMime(source.mime_type) || IMAGE_MIME.test(source.mime_type) || videoHint(source.file_name, source.mime_type));
}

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
  private denied?: Selection;
  private mediaBinding?: MediaBinding;
  readonly tasks = new PageFileTasks();
  private readonly reading = { tools: false, files: false };

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly snapshot = () => this.connected;
  readonly mediaSnapshot = () => this.mediaBinding;
  get cacheIdentity() { return this.cached; }
  mediaDenied(scope: ResourceIdentity | null | undefined, client: object | undefined): boolean {
    return !!scope && !!this.denied && this.denied.client === client && sameSession(this.denied.identity, scope);
  }

  updateMedia(binding: MediaBinding, scope: ResourceIdentity | null, owner: Owner | undefined, files: FileTransferController) {
    if (this.mediaBinding === binding) return;
    const previous = this.mediaBinding;
    this.mediaBinding = binding;
    if (binding.reset && binding.reset !== previous?.reset) this.resetFiles(scope, owner, files);
    const snapshot = files.snapshot();
    const entry = snapshot.activeKey ? snapshot.files.get(snapshot.activeKey) : undefined;
    if (binding.access !== "online" && snapshot.activeIntent === "auto" && deliveryMedia(entry?.descriptor, entry?.current?.preview.kind)) files.cancel(snapshot.activeKey);
    this.notify();
  }

  private resetFiles(scope: ResourceIdentity | null, owner: Owner | undefined, files: FileTransferController) {
    if (!scope || !this.cached || !sameSession(this.cached, scope)) return;
    if (owner?.ownerId === this.cached.ownerId && this.tasks.current(files)) this.tasks.invalidate(scope);
  }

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
      if (selection && scope && sameSession(this.blockedBranch, scope)) return;
      // 父入口撤下未核实的目标；重新提供目标即表示已核实，不比较两次叶 ID。
      this.blockedBranch = undefined;
    }
    if (!selection || !owner || owner.ownerId !== selection.identity.ownerId || this.connected) return;
    const { identity, client } = selection;
    const binding = this.candidate ??= { selection, transport: new SessionResourceTransport(client, identity.endpointId, identity.sessionId) };
    const { transport } = binding;
    if (!transport.connect(frame => tools.receive(frame), () => {
      if (this.connected !== binding) return;
      this.denied = selection;
      this.detach(files, tools, true);
    })) return;
    this.cached = identity;
    this.connected = binding;
    this.readyRef.current = true;
    this.notify();
  }

  invalidateBranch(scope: ResourceIdentity, files: FileTransferController, tools: ToolDetailsController): void {
    this.tasks.invalidate(scope);
    const current = this.cached ?? this.candidate?.selection.identity;
    if (!current || !sameSession(current, scope)) return;
    // 若目标已经撤下，不等待第二次空目标提交。
    this.blockedBranch = this.targetScope && sameSession(this.targetScope, scope) ? current : undefined;
    this.candidate = undefined;
    this.detach(files, tools, true);
  }

  mount(tools: ToolDetailsController): () => void {
    const unmount = this.tasks.mount();
    const pageHide = () => this.detach(undefined, tools, false);
    window.addEventListener("pagehide", pageHide);
    return () => {
      window.removeEventListener("pagehide", pageHide);
      pageHide();
      unmount();
    };
  }

  setReading(source: keyof ResourceConnection["reading"], reading: boolean): boolean {
    this.reading[source] = reading;
    return this.reading.tools || this.reading.files;
  }

  private detach(files: FileTransferController | undefined, tools: ToolDetailsController, reset: boolean): void {
    const previous = this.connected;
    this.readyRef.current = false;
    this.connected = null;
    tools.disconnect();
    if (reset) {
      if (this.cached && files && this.denied && this.denied === previous?.selection) this.tasks.forget(this.cached.deviceId);
      this.cached = undefined;
    }
    previous?.transport.disconnect();
    if (previous) this.notify();
  }

  private notify(): void { for (const listener of this.listeners) listener(); }
}

/** 资源只绑定已核实的 Control 会话；普通叶推进和 Worker 换代均不重建传输。 */
export function useSessionFiles({ target, ownerId, devices, setReading, toolDetailsController, media, discovery, workspaceVisible }: Options) {
  const updateGuard = useAppUpdateGuard();
  const [resources] = useState(() => new ResourceConnection());
  const connected = useSyncExternalStore(resources.subscribe, resources.snapshot, resources.snapshot);
  const [owner, setOwner] = useState<Owner>();
  const client = target?.client;
  const deviceId = target?.deviceId ?? media?.scope?.deviceId;
  const endpointId = target?.endpointId ?? media?.scope?.endpointId;
  const sessionId = target?.sessionId ?? media?.scope?.sessionId;
  const leafId = target?.leafId ?? null;
  const pairedAt = devices.find(device => device.deviceId === deviceId)?.pairedAt;
  const scope = useMemo(() => deviceId && endpointId && sessionId ? { deviceId, endpointId, sessionId } : null, [deviceId, endpointId, sessionId]);
  const identity = useMemo(() => scope && ownerId && pairedAt ? { ...scope, ownerId, pairedAt } : undefined, [scope, ownerId, pairedAt]);
  const selection = useMemo(() => client && identity ? { client, identity } : null, [client, identity]);
  const { tasks } = resources;
  useSyncExternalStore(tasks.subscribe, tasks.snapshot, tasks.snapshot);
  const reconnect = !!discovery;
  const fresh = useMemo(() => new FileTransferController({ reconnect: reconnect && !!identity, pool: tasks.pool }), [identity, reconnect, tasks]);
  const controller = identity ? tasks.lookup(identity) ?? fresh : fresh;
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot);

  useEffect(() => {
    if (!ownerId) return;
    let valid = true;
    void resolveOwner(ownerId).then(resolved => { if (valid) setOwner(resolved); }).catch(() => undefined);
    return () => { valid = false; };
  }, [ownerId]);

  const mediaSource = media?.grant?.proof.source;
  const mediaClient = media?.grant?.proof.client;
  const mediaScope = media?.scope;
  const resetMedia = media?.reset;
  const mediaAccess = resources.mediaDenied(mediaScope, mediaClient) ? "blocked" : media?.access ?? "online";
  const mediaKey = media?.grant?.key;
  const mediaBinding = useMemo(() => ({ access: mediaAccess, source: mediaSource, client: mediaClient, key: mediaKey, reset: resetMedia }),
    [mediaAccess, mediaSource, mediaClient, mediaKey, resetMedia]);
  const committedMedia = useSyncExternalStore(resources.subscribe, resources.mediaSnapshot, resources.mediaSnapshot);
  useLayoutEffect(() => {
    resources.updateMedia(mediaBinding, mediaScope ?? null, owner, controller);
    resources.update(selection, scope, owner, ownerId, devices, controller, toolDetailsController);
    const selected = resources.snapshot();
    tasks.update(controller, identity, owner?.ownerId === ownerId ? owner?.selfSenderRef : undefined,
      entry => isAuthorized(entry, ownerId, devices), selected?.selection === selection ? client : undefined, discovery,
      () => { if (identity) resources.invalidateBranch(identity, controller, toolDetailsController); });
  });
  useLayoutEffect(() => resources.mount(toolDetailsController), [resources, toolDetailsController]);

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
      return tasks.current(controller) && !!current && controller.snapshot().scopeToken === state.scopeToken && isAuthorized(current, ownerId, devices)
        && (!scope || sameSession(current, scope));
    }, updateGuard.isHandingOff, workspaceVisible), [controller, state, ready, resources, connected, onFileReading, ownerId, devices, scope, tasks, updateGuard, workspaceVisible]);
  const guarded = media !== undefined;
  const mediaCurrent = media?.grant?.proof.current;
  const guardedView = useMemo(() => {
    if (!guarded) return view;
    const canShow = () => mediaBinding === committedMedia && resources.mediaSnapshot() === mediaBinding
      && !!mediaScope && !!resources.cacheIdentity && sameSession(mediaScope, resources.cacheIdentity)
      && mediaAccess !== "blocked" && (mediaAccess !== "online" || mediaCurrent?.());
    const canOpen = (file: FileSource) => !deliveryMedia(file, controller.snapshot().files.get(fileKey(file))?.current?.preview.kind)
      || (canShow() && mediaAccess === "online");
    const isMedia = (id: string) => {
      const entry = controller.snapshot().files.get(id);
      return deliveryMedia(entry?.descriptor, entry?.current?.preview.kind);
    };
    return {
      ...view,
      get scopeToken() { return view.scopeToken; },
      get active() { return view.active; },
      get activeKey() { return view.activeKey; },
      get activeIntent() { return view.activeIntent; },
      getState(id) {
        const state = view.getState(id);
        if (!isMedia(id)) return state;
        if (!canShow()) return undefined;
        if (mediaAccess !== "retained" || state?.phase === "ready" || state?.stream) return state;
        // 已逐出的原件仍有核验过的类型与头部尺寸。断线不应让它重新并组或退回方形。
        if (!state?.preview) return undefined;
        const { fileName, mimeType, byteLength, preview } = state;
        return { phase: "idle", receivedBytes: 0, fileName, mimeType, byteLength, preview };
      },
      listen: file => { if (canShow()) view.listen?.(file); },
      download: (file, consumer) => canOpen(file) ? view.download?.(file, consumer) ?? Promise.resolve() : Promise.resolve(),
      open: (file, intent) => canOpen(file) ? view.open(file, intent) : Promise.resolve(),
      retry: (file, intent) => canOpen(file) ? view.retry?.(file, intent) ?? Promise.resolve() : Promise.resolve(),
      touch: (file) => { if (canOpen(file)) view.touch?.(file); },
      pin: (id) => { if (!isMedia(id) || canShow()) view.pin(id); },
      cancel: (id, consumer) => { if (!id || !isMedia(id) || canShow()) view.cancel(id, consumer); },
      rememberPoster: (id, ...args) => { if (!isMedia(id) || canShow()) view.rememberPoster?.(id, ...args); },
    } satisfies typeof view;
  }, [view, controller, resources, guarded, mediaBinding, committedMedia, mediaAccess, mediaCurrent, mediaScope]);
  return { controller, tasks, readyRef: resources.readyRef, view: guardedView, mediaAccess, onToolReading, toolConnection, invalidateResourceBranch };
}
