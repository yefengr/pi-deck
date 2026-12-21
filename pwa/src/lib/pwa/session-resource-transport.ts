import { RESOURCE_CHUNK_BYTES, type SessionResourceEvent, type SessionResourceFrame, type SessionResourceRequest } from "@pi-deck/protocol/control";
import { ControlClientError, ControlResponseError, type ControlClient } from "../control/control-client";

export type SessionResourceTarget = {
  client: ControlClient; deviceId: string; endpointId: string; sessionId: string; leafId: string | null;
};
export type FileResourceRequest = Extract<SessionResourceRequest, { type: `file_${string}` }>;
export type ToolResourceRequest = Exclude<SessionResourceRequest, FileResourceRequest>;
type ResourceClient = Pick<ControlClient, "channelId" | "sessionResource" | "onSessionResource">;
type DirectFrame = Exclude<SessionResourceFrame, SessionResourceEvent["frame"]>;
const MAX_CHUNK_BASE64_CHARS = 4 * Math.ceil(RESOURCE_CHUNK_BYTES / 3);

function matchesReply(request: SessionResourceRequest, reply: SessionResourceFrame | undefined): boolean {
  if (request.type === "tool_details_open" || request.type === "tool_details_close") return reply === undefined;
  if (!reply || reply.in_reply_to !== request.id || reply.target_channel_id !== request.channel_id) return false;
  if (request.type === "ping") return reply.type === "pong";
  if (!("session_id" in reply) || reply.session_id !== request.session_id) return false;
  if (reply.type === "file_error") return reply.transfer_id === ("transfer_id" in request ? request.transfer_id : undefined);
  if (request.type === "file_read") return reply.type === "file_chunk" && reply.transfer_id === request.transfer_id
    && reply.offset === request.offset && reply.data_base64.length <= MAX_CHUNK_BASE64_CHARS;
  if (request.type === "file_close") return reply.type === "file_closed" && reply.transfer_id === request.transfer_id;
  if (reply.type !== "file_opened") return false;
  if (request.type === "file_open") return "publication_id" in reply && reply.publication_id === request.publication_id;
  if (request.type === "file_attachment_open") return "attachment_id" in reply && reply.attachment_id === request.attachment_id;
  return "reference" in reply && request.reference.event_id === reply.reference.event_id
    && request.reference.block_index === reply.reference.block_index && request.reference.offset === reply.reference.offset;
}

/** 单个已核实的 Control 目标。客户端已核对 Owner、设备、控制代及外层回执。 */
export class SessionResourceTransport {
  readonly generation = crypto.randomUUID();
  readonly channelId: string;
  private binding?: { stop: () => void; invalidate: () => void };
  private revoked = false;

  constructor(private readonly client: ResourceClient, private readonly endpointId: string, readonly sessionId: string) {
    this.channelId = client.channelId;
  }

  get active(): boolean { return this.binding !== undefined; }

  connect(receive: (frame: SessionResourceEvent["frame"]) => void, invalidate: () => void): boolean {
    if (this.revoked) return false;
    if (this.binding) return true;
    const binding = { stop: () => {}, invalidate };
    try {
      binding.stop = this.client.onSessionResource(event => {
        if (this.binding !== binding || event.slot_id !== this.endpointId || event.session_id !== this.sessionId
          || event.target_channel_id !== this.channelId || event.frame.target_channel_id !== this.channelId
          || event.frame.session_id !== this.sessionId) return;
        if (event.frame.type === "tool_details_chunk" && event.frame.data_base64.length > MAX_CHUNK_BASE64_CHARS) return;
        receive(event.frame);
      });
      this.binding = binding;
      return true;
    } catch { return false; }
  }

  disconnect(): void {
    const binding = this.binding;
    this.binding = undefined;
    binding?.stop();
  }

  readonly sendFile = async (request: FileResourceRequest): Promise<Exclude<DirectFrame, { type: "pong" }>> => {
    return (await this.send(request)) as Exclude<DirectFrame, { type: "pong" }>;
  };

  readonly sendTool = async (request: ToolResourceRequest): Promise<void> => { await this.send(request); };

  private async send(request: SessionResourceRequest): Promise<SessionResourceFrame | undefined> {
    const binding = this.binding;
    if (!binding) throw new ControlClientError("offline", "resource transport is not connected");
    if (request.channel_id !== this.channelId || request.session_id !== this.sessionId) {
      throw new ControlClientError("invalid", "resource request target mismatch");
    }
    let reply: SessionResourceFrame | undefined;
    try {
      reply = await this.client.sessionResource(this.endpointId, this.sessionId, request);
    } catch (error) {
      if (this.binding === binding && error instanceof ControlResponseError && error.code === "unauthorized") {
        this.revoked = true;
        this.disconnect();
        binding.invalidate();
      }
      throw error;
    }
    if (this.binding !== binding) throw new ControlClientError("stale", "resource target changed");
    if (!matchesReply(request, reply)) throw new ControlClientError("invalid_message", "resource response mismatch");
    return reply;
  }
}
