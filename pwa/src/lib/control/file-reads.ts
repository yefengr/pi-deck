import { FILE_BLOCK_BYTES, FILE_TRANSFER_MAX_BYTES, type FileFrame } from "@pi-air/protocol/outer";
import { fileErrorCodeSchema } from "@pi-air/protocol/session";
import type { FileCallbacks, FileOutcome, FileReply, ReadHeader } from "../pi-air/file-route";
import { FileTransferError } from "../pwa/file-transfer-types";

const BLOCK_TIMEOUT_MS = 5_000;
const EMPTY_BYTES = new Uint8Array(0);
type DataHeader = Extract<FileReply["header"], { type: "data" }>;
type ReadData = { bytes: Uint8Array<ArrayBuffer>; sha256: DataHeader["sha256"] };
type Route = FileReply["route"];
type InvalidReply = { route: Route; in_reply_to: string };

type ReadTransport = {
  readonly ownerId: string;
  readonly state: string;
  sendFile(frame: FileFrame<"ownerToRelay">, callbacks: FileCallbacks, valid: () => boolean): boolean;
  on(event: "file", callback: (frame: FileReply) => void): () => void;
  on(event: "fileInvalid", callback: (frame: InvalidReply) => void): () => void;
};

type Receive = (reply?: FileReply) => void;

function supportsReads(relay: object): relay is ReadTransport {
  return "sendFile" in relay && typeof relay.sendFile === "function";
}

function abortError(signal: AbortSignal): FileTransferError {
  return signal.reason instanceof FileTransferError ? signal.reason : new FileTransferError("cancelled");
}

function matchedReply(request: ReadHeader, { route, header, bytes }: FileReply): ReadData {
  if (header.type !== route.op || header.protocol_version !== request.protocol_version
    || header.target_channel_id !== request.channel_id || header.slot_id !== request.slot_id
    || header.session_id !== request.session_id || header.transfer_id !== request.transfer_id || header.offset !== request.offset) {
    throw new FileTransferError("invalid_message");
  }
  if (header.type === "read_error") {
    if (bytes.byteLength !== 0 || !fileErrorCodeSchema.safeParse(header.code).success) throw new FileTransferError("invalid_message");
    throw new FileTransferError(header.code);
  }
  if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer) || header.length !== request.length
    || bytes.byteLength !== request.length || !/^[0-9a-f]{64}$/.test(header.sha256)) throw new FileTransferError("invalid_message");
  return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), sha256: header.sha256 };
}

/** ControlClient 本代的二进制读请求。FileRoutes 管逐跳 ACK；这里仅结算业务回包。 */
export class FileReads {
  private readonly pending = new Map<string, Receive>();
  private connection = new AbortController();
  private readonly unsubscribe: Array<() => void>;

  static create(relay: object, deviceId: string, controlRuntimeId: string): FileReads | undefined {
    if (supportsReads(relay)) return new FileReads(relay, deviceId, controlRuntimeId);
  }

  private constructor(private readonly relay: ReadTransport, private readonly deviceId: string, private readonly runtimeId: string) {
    this.unsubscribe = [
      relay.on("file", reply => {
        if (this.matchesRoute(reply.route)) this.pending.get(reply.header.in_reply_to)?.(reply);
      }),
      relay.on("fileInvalid", ({ route, in_reply_to }) => {
        if (this.matchesRoute(route)) this.pending.get(in_reply_to)?.();
      }),
    ];
  }

  reset(): void {
    this.connection.abort(new FileTransferError("disconnected"));
    this.connection = new AbortController();
  }

  close(): void {
    this.reset();
    for (const stop of this.unsubscribe) stop();
  }

  async read(header: ReadHeader, parent: AbortSignal): Promise<Uint8Array> {
    const signal = AbortSignal.any([parent, this.connection.signal]);
    if (signal.aborted) throw abortError(signal);
    if (!Number.isSafeInteger(header.offset) || header.offset < 0 || Object.is(header.offset, -0) || !Number.isSafeInteger(header.length)
      || header.length < 1 || header.length > FILE_BLOCK_BYTES || header.offset + header.length > FILE_TRANSFER_MAX_BYTES) {
      throw new FileTransferError("invalid_message");
    }
    const { bytes, sha256 } = await this.receive(header, signal);
    if (signal.aborted) throw abortError(signal);
    // WebCrypto 不支持取消：保留窗口额度，等真实校验完毕再结算旧请求。
    let hash: ArrayBuffer;
    try { hash = await crypto.subtle.digest("SHA-256", bytes); }
    catch {
      if (signal.aborted) throw abortError(signal);
      throw new FileTransferError("io_error");
    }
    if (signal.aborted) throw abortError(signal);
    const actual = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
    if (actual !== sha256) throw new FileTransferError("integrity_mismatch");
    return bytes;
  }

  private matchesRoute(route: Route): boolean {
    return this.relay.state === "open" && route.type === "route" && route.purpose === "control" && route.traffic_class === "bulk"
      && route.device_id === this.deviceId && route.target.kind === "control" && route.target.control_runtime_id === this.runtimeId
      && route.target_owner_id === this.relay.ownerId && (route.op === "data" || route.op === "read_error");
  }

  private receive(header: ReadHeader, signal: AbortSignal): Promise<ReadData> {
    return new Promise((resolve, reject) => {
      let sent = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (this.pending.get(header.id) !== receive) return false;
        this.pending.delete(header.id);
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        route.abort();
        return true;
      };
      const fail = (error: FileTransferError) => { if (cleanup()) reject(error); };
      const abort = () => fail(abortError(signal));
      const route = new AbortController();
      const receive: Receive = reply => {
        if (!sent || !cleanup()) return;
        // 先结算逐跳等待：有效业务回包可以早于 ACK 到达。
        try {
          if (!reply) throw new FileTransferError("invalid_message");
          resolve(matchedReply(header, reply));
        } catch (error) { reject(error); }
      };
      this.pending.set(header.id, receive);
      signal.addEventListener("abort", abort, { once: true });
      const admitted = (outcome: FileOutcome) => {
        if (route.signal.aborted) return;
        switch (outcome) {
          case "accepted":
            if (sent && timer === undefined) timer = setTimeout(() => fail(new FileTransferError("timeout")), BLOCK_TIMEOUT_MS);
            break;
          case "busy": case "timeout": fail(new FileTransferError(outcome)); break;
          case "denied": fail(new FileTransferError("permission_denied")); break;
          case "stale": case "closed": fail(new FileTransferError("disconnected")); break;
        }
      };
      try {
        const queued = this.relay.sendFile({
          route: { type: "route", op: "read", purpose: "control", traffic_class: "bulk", device_id: this.deviceId,
            route_id: crypto.randomUUID(), target: { kind: "control", control_runtime_id: this.runtimeId } },
          header, bytes: EMPTY_BYTES,
        }, { signal: route.signal, sent: () => { sent = true; }, admitted }, () => this.relay.state === "open" && !signal.aborted);
        if (!queued) fail(new FileTransferError("disconnected"));
      } catch {
        fail(new FileTransferError("invalid_message"));
      }
    });
  }
}
