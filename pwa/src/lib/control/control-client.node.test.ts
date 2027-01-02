import { describe, expect, test, vi } from "vitest";
import {
  SHELL_INIT_TIMEOUT_MS, WORKER_START_PHASE_TIMEOUT_MS, WORKTREE_CREATE_REPLY_TIMEOUT_MS,
} from "../../../../host/src/lifecycle-timeouts";
import {
  CONTROL_VERSION,
  decodeControlRequest,
  encodeControlEvent,
  encodeControlResponse,
  QUOTA_SUBSCRIPTION_RENEW_MS,
} from "@pi-air/protocol/control";
import type { CompletionRecord, ControlRequest, ControlResponse, LaunchWireModel, NotificationBinding, ProviderQuotaEvent, SessionResourceEvent, SlotSummary, WorktreeSummary } from "@pi-air/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import { QuotaTransportDisconnected } from "./provider-quota-subscription";
import {
  ControlClient,
  ControlResponseError,
  DEFAULT_CONTROL_TIMEOUT_MS,
  FILE_DIGEST_TIMEOUT_MS,
  MAX_PENDING_CONTROL_REQUESTS,
  SLOT_LAUNCH_TIMEOUT_MS,
  type ControlTransport,
} from "./control-client";

const OWNER_ID = "owner-test";
const DEVICE_ID = identity(1);
const OTHER_DEVICE_ID = identity(2);
const CONTROL_RUNTIME_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CONTROL_RUNTIME_ID = "22222222-2222-4222-8222-333333333333";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const NEXT_CURSOR = "44444444-4444-4444-8444-444444444444";
const SLOT_ID = "55555555-5555-4555-8555-555555555555";
const SESSION_ID = "66666666-6666-4666-8666-666666666666";
const RUNTIME_INSTANCE_ID = "77777777-7777-4777-8777-777777777777";

const RUNNING_SLOT: SlotSummary = {
  slot_id: SLOT_ID,
  project_id: PROJECT_ID,
  session_id: SESSION_ID,
  state: "starting",
  runtime_instance_id: RUNTIME_INSTANCE_ID,
};
const STOPPED_SLOT: SlotSummary = {
  slot_id: SLOT_ID,
  project_id: PROJECT_ID,
  session_id: SESSION_ID,
  state: "stopped",
};

function identity(byte: number): string {
  return btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)));
}

class FakeTransport implements ControlTransport {
  readonly ownerId: string;
  state = "open";
  accept = true;
  readonly sent: OwnerRoute[] = [];
  private readonly routeListeners = new Set<(route: RouteToOwner) => void>();
  private readonly stateListeners = new Set<(state: string) => void>();

  constructor(ownerId = OWNER_ID) {
    this.ownerId = ownerId;
  }

  sendRoute(route: OwnerRoute): boolean {
    if (!this.accept) return false;
    this.sent.push(route);
    return true;
  }

  on(event: "route", callback: (route: RouteToOwner) => void): () => void;
  on(event: "state", callback: (state: string) => void): () => void;
  on(
    event: "route" | "state",
    callback: ((route: RouteToOwner) => void) | ((state: string) => void),
  ): () => void {
    if (event === "route") {
      const listener = callback as (route: RouteToOwner) => void;
      this.routeListeners.add(listener);
      return () => {
        this.routeListeners.delete(listener);
      };
    }
    const listener = callback as (state: string) => void;
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  emitRoute(route: RouteToOwner): void {
    for (const listener of [...this.routeListeners]) listener(route);
  }

  setState(state: string): void {
    this.state = state;
    for (const listener of [...this.stateListeners]) listener(state);
  }

  listenerCounts(): { route: number; state: number } {
    return { route: this.routeListeners.size, state: this.stateListeners.size };
  }
}

function createClient(transport = new FakeTransport(), options: Partial<{ channelId: string; fileChannelId: string; timeoutMs: number }> = {}): ControlClient {
  return new ControlClient({ relay: transport, deviceId: DEVICE_ID, controlRuntimeId: CONTROL_RUNTIME_ID, ...options });
}

function routeFor(ct: string, overrides: Partial<RouteToOwner> = {}): RouteToOwner {
  return {
    type: "route",
    device_id: DEVICE_ID,
    purpose: "control",
    target: { kind: "control", control_runtime_id: CONTROL_RUNTIME_ID },
    route_id: "route-1",
    traffic_class: "control",
    ct,
    target_owner_id: OWNER_ID,
    delivery_id: "delivery-1",
    ...overrides,
  };
}

function lastRequest(transport: FakeTransport): ControlRequest {
  const route = transport.sent[transport.sent.length - 1];
  if (route === undefined) throw new Error("no route was sent");
  return decodeControlRequest(route.ct);
}

function projectsResponse(request: ControlRequest, overrides: { in_reply_to?: string; target_channel_id?: string } = {}): ControlResponse {
  return {
    type: "list_projects_result",
    control_version: CONTROL_VERSION,
    in_reply_to: overrides.in_reply_to ?? request.request_id,
    target_channel_id: overrides.target_channel_id ?? request.channel_id,
    status: "ok",
    result: { items: [{ project_id: PROJECT_ID, name: "Alpha" }] },
  };
}

function slotsResponse(request: ControlRequest): ControlResponse {
  return {
    type: "list_slots_result",
    control_version: CONTROL_VERSION,
    in_reply_to: request.request_id,
    target_channel_id: request.channel_id,
    status: "ok",
    result: { items: [] },
  };
}

function operationResponse(request: ControlRequest, operation: "start_slot" | "resume_slot"): ControlResponse {
  const base = {
    control_version: CONTROL_VERSION,
    in_reply_to: request.request_id,
    target_channel_id: request.channel_id,
    status: "ok" as const,
    result: { operation, slot: RUNNING_SLOT },
  };
  return operation === "start_slot"
    ? { ...base, type: "start_slot_result", result: { operation: "start_slot", slot: RUNNING_SLOT } }
    : { ...base, type: "resume_slot_result", result: { operation: "resume_slot", slot: RUNNING_SLOT } };
}

function stopResponse(request: ControlRequest): ControlResponse {
  return {
    type: "stop_slot_result",
    control_version: CONTROL_VERSION,
    in_reply_to: request.request_id,
    target_channel_id: request.channel_id,
    status: "ok",
    result: STOPPED_SLOT,
  };
}

function errorResponse(request: ControlRequest, code: "slot_active" | "stale"): ControlResponse {
  return {
    type: `${request.type}_result`,
    control_version: CONTROL_VERSION,
    in_reply_to: request.request_id,
    target_channel_id: request.channel_id,
    status: "error",
    error: { code },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function quotaRequest(transport: FakeTransport) {
  const request = lastRequest(transport);
  if (request.type !== "provider_manage" || request.operation.kind !== "quotas") throw new Error("no quota request");
  return { request, operation: request.operation };
}

type QuotaTicket = ReturnType<typeof quotaRequest>;
function quotaAck(transport: FakeTransport, { request, operation }: QuotaTicket, options?: { code?: "unauthorized"; id?: string }) {
  const header = { type: "provider_manage_result" as const, control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id };
  transport.emitRoute(routeFor(encodeControlResponse(options?.code
    ? { ...header, status: "error", error: { code: options.code } }
    : { ...header, status: "ok", result: { quotaSubscriptionId: options?.id ?? operation.subscriptionId } })));
}

function quotaEvent({ request, operation }: QuotaTicket, sequence: number, update: ProviderQuotaEvent["update"]): ProviderQuotaEvent {
  return { type: "provider_quota", control_version: CONTROL_VERSION, project_id: request.project_id, group_id: operation.groupId,
    subscription_id: operation.subscriptionId, target_channel_id: request.channel_id, sequence, update };
}

const quotaItem = (id = SLOT_ID, refreshing = false): ProviderQuotaEvent["update"] => ({
  kind: "item", entry: { id, name: "Quota test", value: { kind: "pending" } }, refreshing,
});

function pushQuota(transport: FakeTransport, event: ProviderQuotaEvent, overrides?: Partial<RouteToOwner>) {
  transport.emitRoute(routeFor(encodeControlEvent(event), overrides));
}

describe("ControlClient quota subscription", () => {
  test("accepts initial events ahead of the matching receipt and rejects every stale scope, sequence and non-member", async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const update = vi.fn();
      const error = vi.fn();
      const handle = client.subscribeProviderQuota(PROJECT_ID, NEXT_CURSOR, update, error);
      const first = quotaRequest(transport);
      expect(first.operation).toMatchObject({ action: "subscribe", groupId: NEXT_CURSOR });
      const reset = quotaEvent(first, 1, { kind: "reset", ids: [SLOT_ID] });
      for (const invalid of [
        { ...reset, target_channel_id: "other-channel" }, { ...reset, project_id: SESSION_ID },
        { ...reset, group_id: SESSION_ID }, { ...reset, subscription_id: SESSION_ID },
      ]) pushQuota(transport, invalid);
      pushQuota(transport, reset, { target_owner_id: "other-owner" });
      pushQuota(transport, reset, { device_id: OTHER_DEVICE_ID });
      pushQuota(transport, reset, { target: { kind: "control", control_runtime_id: OTHER_CONTROL_RUNTIME_ID } });
      transport.emitRoute(routeFor(btoa(JSON.stringify({ ...reset, update: { kind: "reset", ids: [SLOT_ID, SLOT_ID] } }))));
      transport.emitRoute(routeFor(btoa(JSON.stringify({ ...reset, in_reply_to: first.request.request_id }))));
      pushQuota(transport, quotaEvent(first, 3, quotaItem()));
      expect(update).not.toHaveBeenCalled();
      pushQuota(transport, reset);
      pushQuota(transport, quotaEvent(first, 30, quotaItem(SESSION_ID)));
      pushQuota(transport, quotaEvent(first, 2, quotaItem()));
      pushQuota(transport, reset);
      pushQuota(transport, quotaEvent(first, 2, quotaItem(SLOT_ID, true)));
      pushQuota(transport, quotaEvent(first, 3, { kind: "reset", ids: [SESSION_ID] }));
      pushQuota(transport, quotaEvent(first, 4, quotaItem()));
      pushQuota(transport, quotaEvent(first, 4, quotaItem(SESSION_ID)));
      expect(update.mock.calls).toEqual([[reset.update], [quotaItem()], [{ kind: "reset", ids: [SESSION_ID] }], [quotaItem(SESSION_ID)]]);
      const refreshing = handle.refresh();
      quotaAck(transport, first, { id: SESSION_ID });
      await flushMicrotasks();
      expect(transport.sent).toHaveLength(1);
      quotaAck(transport, first);
      await vi.advanceTimersByTimeAsync(0);
      const refresh = quotaRequest(transport);
      expect(refresh.operation).toEqual({ ...first.operation, action: "refresh" });
      quotaAck(transport, refresh);
      await expect(refreshing).resolves.toBeUndefined();
      expect(update).toHaveBeenCalledTimes(4);
      expect(error).not.toHaveBeenCalled();
    } finally { client.close(); vi.useRealTimers(); }
  });

  test("renews without fetching data and reconnects with only a fresh read-only subscription", async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const update = vi.fn();
      const error = vi.fn();
      const handle = client.subscribeProviderQuota(PROJECT_ID, NEXT_CURSOR, update, error);
      const first = quotaRequest(transport);
      quotaAck(transport, first);
      pushQuota(transport, quotaEvent(first, 1, { kind: "reset", ids: [SLOT_ID] }));
      await vi.advanceTimersByTimeAsync(QUOTA_SUBSCRIPTION_RENEW_MS - 1);
      expect(transport.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const renew = quotaRequest(transport);
      expect(renew.operation).toEqual({ ...first.operation, action: "renew" });
      quotaAck(transport, renew);
      expect(update).toHaveBeenCalledTimes(1);
      const outcome = expect(handle.refresh()).rejects.toMatchObject({ code: "stale" });
      await vi.advanceTimersByTimeAsync(0);
      const refresh = quotaRequest(transport);
      expect(refresh.operation.action).toBe("refresh");
      transport.setState("reconnecting");
      transport.setState("closed");
      await outcome;
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(QuotaTransportDisconnected));
      transport.setState("open");
      transport.setState("open");
      const reconnected = quotaRequest(transport);
      expect(reconnected.operation.action).toBe("subscribe");
      expect(reconnected.operation.subscriptionId).not.toBe(first.operation.subscriptionId);
      quotaAck(transport, refresh);
      pushQuota(transport, quotaEvent(first, 2, quotaItem()));
      expect(update).toHaveBeenCalledTimes(1);
      quotaAck(transport, reconnected);
      pushQuota(transport, quotaEvent(reconnected, 1, { kind: "reset", ids: [] }));
      expect(update).toHaveBeenCalledTimes(2);
      expect(transport.sent).toHaveLength(4);
      handle.close();
      const unsubscribe = quotaRequest(transport);
      expect(unsubscribe.operation).toEqual({ ...reconnected.operation, action: "unsubscribe" });
      quotaAck(transport, unsubscribe);
      pushQuota(transport, quotaEvent(reconnected, 2, { kind: "reset", ids: [SLOT_ID] }));
      await vi.advanceTimersByTimeAsync(2 * QUOTA_SUBSCRIPTION_RENEW_MS);
      expect(update).toHaveBeenCalledTimes(2);
      expect(transport.sent).toHaveLength(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally { client.close(); vi.useRealTimers(); }
    expect(transport.listenerCounts()).toEqual({ route: 0, state: 0 });
  });

  test("revoked refresh and denied subscription invalidate early data without retrying", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const update = vi.fn();
      const error = vi.fn();
      const handle = client.subscribeProviderQuota(PROJECT_ID, NEXT_CURSOR, update, error);
      const first = quotaRequest(transport);
      quotaAck(transport, first);
      pushQuota(transport, quotaEvent(first, 1, { kind: "reset", ids: [SLOT_ID] }));
      const rejection = expect(handle.refresh()).rejects.toMatchObject({ code: "unauthorized" });
      await vi.waitFor(() => expect(quotaRequest(transport).operation.action).toBe("refresh"));
      quotaAck(transport, quotaRequest(transport), { code: "unauthorized" });
      await rejection;
      pushQuota(transport, quotaEvent(first, 2, quotaItem()));
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "unauthorized" }));
      expect(update).toHaveBeenCalledTimes(1);
      handle.close();
      client.subscribeProviderQuota(PROJECT_ID, NEXT_CURSOR, update, error);
      const denied = quotaRequest(transport);
      pushQuota(transport, quotaEvent(denied, 1, { kind: "reset", ids: [SLOT_ID] }));
      quotaAck(transport, denied, { code: "unauthorized" });
      await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
      pushQuota(transport, quotaEvent(denied, 2, quotaItem()));
      expect(update).toHaveBeenCalledTimes(2);
      expect(transport.sent).toHaveLength(4);
      expect(quotaRequest(transport).operation.action).toBe("unsubscribe");
      quotaAck(transport, quotaRequest(transport));
      transport.setState("reconnecting");
      transport.setState("open");
      expect(transport.sent).toHaveLength(4);
      expect(error).toHaveBeenCalledTimes(2);
    } finally { client.close(); }
  });

  test("a timed-out subscribe clears early state and client close leaves no timers or route listeners", async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = createClient(transport, { timeoutMs: 100 });
    try {
      const update = vi.fn();
      const error = vi.fn();
      client.subscribeProviderQuota(PROJECT_ID, NEXT_CURSOR, update, error);
      const first = quotaRequest(transport);
      pushQuota(transport, quotaEvent(first, 1, { kind: "reset", ids: [SLOT_ID] }));
      await vi.advanceTimersByTimeAsync(100);
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "timeout" }));
      expect(quotaRequest(transport).operation).toEqual({ ...first.operation, action: "unsubscribe" });
      quotaAck(transport, first);
      pushQuota(transport, quotaEvent(first, 2, quotaItem()));
      expect(update).toHaveBeenCalledTimes(1);
      client.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(transport.listenerCounts()).toEqual({ route: 0, state: 0 });
    } finally { client.close(); vi.useRealTimers(); }
  });

  test("a closed event ends the subscription and cancels the renewal timer", async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const update = vi.fn();
      client.subscribeProviderQuota(PROJECT_ID, NEXT_CURSOR, update, vi.fn());
      const first = quotaRequest(transport);
      quotaAck(transport, first);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      pushQuota(transport, quotaEvent(first, 1, { kind: "closed" }));
      pushQuota(transport, quotaEvent(first, 2, { kind: "reset", ids: [] }));
      expect(update).toHaveBeenCalledExactlyOnceWith({ kind: "closed" });
      transport.setState("reconnecting");
      transport.setState("open");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2 * QUOTA_SUBSCRIPTION_RENEW_MS);
      expect(transport.sent).toHaveLength(1);
    } finally { client.close(); vi.useRealTimers(); }
  });
});

describe("ControlClient session resources", () => {
  test("matches both request layers and ignores wrong targets or unsolicited response bodies", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const frame = { protocol_version: 3, type: "file_digest", id: "file-1", channel_id: client.channelId,
        session_id: SESSION_ID, transfer_id: "transfer" } as const;
      const settled = vi.fn();
      const result = client.sessionResource(SLOT_ID, SESSION_ID, frame).then(settled);
      const request = lastRequest(transport);
      expect(request).toEqual({ type: "session_resource", control_version: CONTROL_VERSION, request_id: expect.any(String),
        channel_id: client.channelId, slot_id: SLOT_ID, session_id: SESSION_ID, frame });
      expect(request.request_id).not.toBe(frame.id);
      const inner = { type: "file_digest_result", protocol_version: 3, in_reply_to: frame.id, session_id: SESSION_ID,
        target_channel_id: client.channelId, transfer_id: frame.transfer_id, byte_length: 1,
        file_version: "a".repeat(64), sha256: "b".repeat(64) } as const;
      const reply = { type: "session_resource_result", control_version: CONTROL_VERSION, in_reply_to: request.request_id,
        target_channel_id: client.channelId, status: "ok", result: { slot_id: SLOT_ID, session_id: SESSION_ID, frame: inner } } as const;
      for (const bad of [
        { ...reply, in_reply_to: frame.id }, { ...reply, result: { ...reply.result, slot_id: PROJECT_ID } },
        { ...reply, result: { ...reply.result, session_id: PROJECT_ID, frame: { ...inner, session_id: PROJECT_ID } } },
        { ...reply, result: { ...reply.result, frame: { ...inner, in_reply_to: request.request_id } } },
        { ...reply, result: { ...reply.result, frame: { ...inner, transfer_id: "other" } } },
        { ...reply, result: { slot_id: SLOT_ID, session_id: SESSION_ID } },
        projectsResponse(request),
      ]) transport.emitRoute(routeFor(encodeControlResponse(bad)));
      const ct = encodeControlResponse(reply);
      transport.emitRoute(routeFor(ct, { target_owner_id: "other-owner" }));
      transport.emitRoute(routeFor(btoa(JSON.stringify({ ...reply, result: { ...reply.result, frame: { ...inner, secret: "no" } } }))));
      await flushMicrotasks();
      expect(settled).not.toHaveBeenCalled();
      transport.emitRoute(routeFor(ct));
      await result;
      expect(settled).toHaveBeenCalledExactlyOnceWith(inner);
    } finally { client.close(); }
  });

  test("pins the file channel through reopen and leaves ordinary control on its own channel", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport, { channelId: "control-page", fileChannelId: "logical-file" });
    try {
      const frame = { protocol_version: 3, type: "file_open", id: "reopen", channel_id: client.fileChannelId,
        session_id: SESSION_ID, publication_id: "published", resume_anchor: NEXT_CURSOR } as const;
      await expect(client.sessionResource(SLOT_ID, SESSION_ID, { ...frame, channel_id: client.channelId })).rejects.toMatchObject({ code: "invalid" });
      const pending = client.sessionResource(SLOT_ID, SESSION_ID, frame);
      const request = lastRequest(transport);
      expect(request).toMatchObject({ channel_id: "logical-file", frame });
      const inner = { type: "file_opened", protocol_version: 3, in_reply_to: frame.id, session_id: SESSION_ID,
        target_channel_id: client.fileChannelId, transfer_id: "new-transfer", publication_id: frame.publication_id,
        resume_anchor: NEXT_CURSOR, file_version: "a".repeat(64), file_name: "a.txt", mime_type: "text/plain",
        byte_length: 1, preview: { kind: "text" } } as const;
      const reply = { type: "session_resource_result", control_version: CONTROL_VERSION, in_reply_to: request.request_id,
        target_channel_id: client.fileChannelId, status: "ok", result: { slot_id: SLOT_ID, session_id: SESSION_ID, frame: inner } } as const;
      transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result: { ...reply.result, frame: { ...inner, resume_anchor: PROJECT_ID } } })));
      transport.emitRoute(routeFor(encodeControlResponse({ ...reply, target_channel_id: client.channelId,
        result: { ...reply.result, frame: { ...inner, target_channel_id: client.channelId } } })));
      transport.emitRoute(routeFor(encodeControlResponse(reply)));
      await expect(pending).resolves.toEqual(inner);
      const normal = client.listProjects();
      const regular = lastRequest(transport);
      expect(regular.channel_id).toBe("control-page");
      transport.emitRoute(routeFor(encodeControlResponse(projectsResponse(regular))));
      await expect(normal).resolves.toMatchObject({ items: [expect.objectContaining({ project_id: PROJECT_ID })] });
    } finally { client.close(); }
  });

  test("uses the dedicated digest deadline without extending other control requests", async () => {
    vi.useFakeTimers();
    const client = createClient(new FakeTransport(), { timeoutMs: 25 });
    try {
      const frame = { protocol_version: 3, type: "file_digest", id: "digest", channel_id: client.fileChannelId,
        session_id: SESSION_ID, transfer_id: "transfer" } as const;
      expect(client.fileChannelId).toBe(client.channelId);
      const digest = client.sessionResource(SLOT_ID, SESSION_ID, frame).catch((error: unknown) => error);
      const close = client.sessionResource(SLOT_ID, SESSION_ID, { ...frame, type: "file_close" }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(25);
      await expect(close).resolves.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(FILE_DIGEST_TIMEOUT_MS - 26);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(digest).resolves.toMatchObject({ code: "timeout" });
    } finally { client.close(); vi.useRealTimers(); }
  });

  test("separates tool events from quota and direct receipts, and detaches listeners", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const receive = vi.fn();
      const remove = client.onSessionResource(receive);
      const quotaUpdate = vi.fn();
      client.subscribeProviderQuota(PROJECT_ID, NEXT_CURSOR, quotaUpdate, vi.fn());
      const quota = quotaRequest(transport);
      quotaAck(transport, quota);
      const tool = { protocol_version: 3, type: "tool_details_open", id: "detail-1", channel_id: client.channelId,
        session_id: SESSION_ID, leaf_id: "leaf", group_id: "group", tool_ref: { call_entry_id: "entry", tool_call_id: "call" } } as const;
      const pending = client.sessionResource(SLOT_ID, SESSION_ID, tool);
      const request = lastRequest(transport);
      const event: SessionResourceEvent = { type: "session_resource_event", control_version: CONTROL_VERSION,
        slot_id: SLOT_ID, session_id: SESSION_ID, target_channel_id: client.channelId,
        frame: { type: "tool_details_error", protocol_version: 3, in_reply_to: tool.id, target_channel_id: client.channelId,
          session_id: SESSION_ID, leaf_id: tool.leaf_id, group_id: tool.group_id, tool_ref: tool.tool_ref,
          revision: 1, code: "unavailable", terminal: false, retryable: true } };
      const ct = encodeControlEvent(event);
      for (const invalid of [
        { target_owner_id: "other-owner" }, { device_id: OTHER_DEVICE_ID },
        { target: { kind: "control", control_runtime_id: OTHER_CONTROL_RUNTIME_ID } } as const,
      ]) transport.emitRoute(routeFor(ct, invalid));
      transport.emitRoute(routeFor(encodeControlEvent({ ...event, target_channel_id: "other", frame: { ...event.frame, target_channel_id: "other" } })));
      transport.emitRoute(routeFor(btoa(JSON.stringify({ ...event, frame: { ...event.frame, session_id: PROJECT_ID } }))));
      expect(receive).not.toHaveBeenCalled();
      pushQuota(transport, quotaEvent(quota, 1, { kind: "reset", ids: [SLOT_ID] }));
      transport.emitRoute(routeFor(ct));
      expect(quotaUpdate).toHaveBeenCalledExactlyOnceWith({ kind: "reset", ids: [SLOT_ID] });
      expect(receive).toHaveBeenCalledExactlyOnceWith(event);
      transport.emitRoute(routeFor(encodeControlResponse({ type: "session_resource_result", control_version: CONTROL_VERSION,
        target_channel_id: client.channelId, in_reply_to: request.request_id, status: "ok", result: { slot_id: SLOT_ID, session_id: SESSION_ID } })));
      await expect(pending).resolves.toBeUndefined();
      remove();
      transport.emitRoute(routeFor(ct));
      expect(receive).toHaveBeenCalledTimes(1);
    } finally { client.close(); }
  });

  test("refuses invalid nested scope and requests exceeding complete Relay budget before send", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const longId = "\0".repeat(256);
      const tool = { protocol_version: 3, type: "tool_details_open", id: longId, channel_id: client.channelId,
        session_id: SESSION_ID, leaf_id: "leaf", group_id: longId, tool_ref: { call_entry_id: "entry", tool_call_id: "call" } } as const;
      await expect(client.sessionResource(SLOT_ID, SESSION_ID, tool)).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("budget") });
      await expect(client.sessionResource(SLOT_ID, SESSION_ID, { ...tool, channel_id: "other" })).rejects.toMatchObject({ code: "invalid" });
      expect(transport.sent).toHaveLength(0);
    } finally { client.close(); }
  });
});

describe("ControlClient notifications", () => {
  const pairingId = "88888888-8888-4888-8888-888888888888";
  const keyId = "99999999-9999-4999-8999-999999999999";
  const bindingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const mutationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const publicKey = "A".repeat(87);
  const completion: CompletionRecord = {
    project_id: PROJECT_ID, slot_id: SLOT_ID, session_id: SESSION_ID, revision: 4,
    completed_at: 123, unread: true, result_id: "result-new", kind: "run", group_id: "turn", status: "complete", empty: false,
  };
  const replyHeader = (request: ControlRequest) => ({
    control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id,
  });
  const deliver = (transport: FakeTransport, response: ControlResponse, overrides?: Partial<RouteToOwner>) => {
    transport.emitRoute(routeFor(encodeControlResponse(response), overrides));
  };

  test("gets and replaces the binding only on a scoped reply, and surfaces a delete error", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const binding: NotificationBinding = { pairing_id: pairingId, version: 0, key_id: keyId, public_key: publicKey, configured: false };
    try {
      const get = client.notificationBinding({ kind: "get" });
      const getRequest = lastRequest(transport);
      expect(getRequest).toMatchObject({ type: "notification_binding", control_version: CONTROL_VERSION, channel_id: client.channelId, operation: { kind: "get" } });
      deliver(transport, { ...replyHeader(getRequest), type: "notification_binding_result", status: "ok", result: binding });
      await expect(get).resolves.toEqual(binding);

      const mutation = { pairing_id: pairingId, expected_version: 0, mutation_id: mutationId };
      const operation = { kind: "put" as const, ...mutation, key_id: keyId, binding_id: bindingId,
        subscription: { endpoint: "https://example.invalid/sub", p256dh: publicKey, auth: "A".repeat(22) } };
      const put = client.notificationBinding(operation);
      const putRequest = lastRequest(transport);
      expect(putRequest).toMatchObject({ type: "notification_binding", operation });
      expect(putRequest.request_id).not.toBe(getRequest.request_id);
      const settled = vi.fn(); void put.then(settled, settled);
      const result = { ...binding, binding_id: bindingId, version: 1, configured: true };
      const reply = { ...replyHeader(putRequest), type: "notification_binding_result", status: "ok", result } as const;
      for (const route of [
        { target_owner_id: "another-owner" }, { device_id: OTHER_DEVICE_ID },
        { target: { kind: "control" as const, control_runtime_id: OTHER_CONTROL_RUNTIME_ID } },
      ]) deliver(transport, reply, route);
      deliver(transport, { ...reply, in_reply_to: getRequest.request_id });
      deliver(transport, { ...reply, target_channel_id: "another-page" });
      deliver(transport, { ...replyHeader(putRequest), type: "page_activity_result", status: "ok", result: { revision: 0, pairing_id: pairingId } });
      for (const field of ["pairing_id", "key_id", "binding_id"] as const) {
        deliver(transport, { ...reply, result: { ...result, [field]: OTHER_CONTROL_RUNTIME_ID } });
      }
      await flushMicrotasks();
      expect(settled).not.toHaveBeenCalled();
      deliver(transport, reply);
      await expect(put).resolves.toEqual(result);

      const remove = client.notificationBinding({ kind: "delete", ...mutation, expected_version: 1 });
      const removeRequest = lastRequest(transport);
      expect(removeRequest).toMatchObject({ type: "notification_binding", operation: { kind: "delete", ...mutation, expected_version: 1 } });
      const rejected = expect(remove).rejects.toMatchObject({ code: "notification_storage" });
      deliver(transport, { ...replyHeader(removeRequest), type: "notification_binding_result", status: "error", error: { code: "notification_storage" } });
      await rejected;
    } finally { client.close(); }
  });

  test("uses the probe's activity pairing and rejects a different pairing on a bound reply", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      await expect(client.pageActivity({ sequence: 1, active: true, idle_ms: 0 })).rejects.toMatchObject({ code: "invalid" });
      expect(transport.sent).toHaveLength(0);
      const probe = client.pageActivity({ sequence: 1, active: false, idle_ms: 300_000 });
      const request = lastRequest(transport);
      expect(request).toMatchObject({ type: "page_activity", sequence: 1, active: false, idle_ms: 300_000 });
      expect(request).not.toHaveProperty("pairing_id");
      const result = { pairing_id: pairingId, revision: 3 };
      deliver(transport, { ...replyHeader(request), type: "page_activity_result", status: "ok", result });
      await expect(probe).resolves.toEqual(result);

      const activity = client.pageActivity({ sequence: 2, active: true, idle_ms: 100, pairing_id: pairingId });
      const bound = lastRequest(transport);
      expect(bound).toMatchObject({ type: "page_activity", sequence: 2, active: true, idle_ms: 100, pairing_id: pairingId });
      const settled = vi.fn(); void activity.then(settled, settled);
      const reply = { ...replyHeader(bound), type: "page_activity_result", status: "ok", result } as const;
      deliver(transport, { ...reply, result: { ...result, pairing_id: keyId } });
      await flushMicrotasks();
      expect(settled).not.toHaveBeenCalled();
      deliver(transport, reply);
      await expect(activity).resolves.toEqual(result);
    } finally { client.close(); }
  });

  test("separates completion pagination and exact slots; read only accepts the current record of the target session", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      await expect(client.listCompletions({ cursor: NEXT_CURSOR, slot_ids: [SLOT_ID] })).rejects.toMatchObject({ code: "invalid" });
      expect(transport.sent).toHaveLength(0);
      const page = client.listCompletions({ cursor: NEXT_CURSOR });
      const pageRequest = lastRequest(transport);
      expect(pageRequest).toMatchObject({ type: "completion_list", cursor: NEXT_CURSOR });
      expect(pageRequest).not.toHaveProperty("slot_ids");
      const result = { revision: 4, items: [completion] };
      deliver(transport, { ...replyHeader(pageRequest), type: "completion_list_result", status: "ok", result: { ...result, next_cursor: SLOT_ID } });
      await expect(page).resolves.toEqual({ ...result, next_cursor: SLOT_ID });

      const ids = [SLOT_ID];
      const exact = client.listCompletions({ slot_ids: ids });
      const exactRequest = lastRequest(transport);
      expect(exactRequest).toMatchObject({ type: "completion_list", slot_ids: [SLOT_ID] });
      ids[0] = NEXT_CURSOR;
      const exactSettled = vi.fn(); void exact.then(exactSettled, exactSettled);
      const exactReply = { ...replyHeader(exactRequest), type: "completion_list_result", status: "ok", result } as const;
      deliver(transport, { ...exactReply, result: { ...result, next_cursor: SLOT_ID } });
      deliver(transport, { ...exactReply, result: { ...result, items: [{ ...completion, slot_id: NEXT_CURSOR }] } });
      await flushMicrotasks();
      expect(exactSettled).not.toHaveBeenCalled();
      deliver(transport, exactReply);
      await expect(exact).resolves.toEqual(result);

      const target = { slot_id: SLOT_ID, session_id: SESSION_ID, result_id: "result-old", revision: 3 };
      const read = client.readCompletion(target);
      const readRequest = lastRequest(transport);
      expect(readRequest).toMatchObject({ type: "completion_read", ...target });
      const readSettled = vi.fn(); void read.then(readSettled, readSettled);
      const readReply = { ...replyHeader(readRequest), type: "completion_read_result", status: "ok", result } as const;
      deliver(transport, { ...readReply, result: { ...result, items: [{ ...completion, session_id: NEXT_CURSOR }] } });
      await flushMicrotasks();
      expect(readSettled).not.toHaveBeenCalled();
      deliver(transport, readReply);
      await expect(read).resolves.toEqual(result);
    } finally { client.close(); }
  });

  test("broadcasts completion invalidation only on the current authenticated route, including across page channels", () => {
    const transport = new FakeTransport();
    const source = createClient(transport);
    const anotherPage = createClient(transport);
    const first = vi.fn(); const second = vi.fn();
    const unsubscribe = source.onCompletionsChanged(first);
    anotherPage.onCompletionsChanged(second);
    const ct = encodeControlEvent({ type: "completions_changed", control_version: CONTROL_VERSION, revision: 5 });
    try {
      for (const route of [
        { target_owner_id: "another-owner" }, { device_id: OTHER_DEVICE_ID }, { purpose: "pairing" as const },
        { target: { kind: "control" as const, control_runtime_id: OTHER_CONTROL_RUNTIME_ID } },
      ]) transport.emitRoute(routeFor(ct, route));
      transport.setState("closed");
      transport.emitRoute(routeFor(ct));
      expect(first).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();
      transport.setState("open");
      transport.emitRoute(routeFor(ct));
      expect(first).toHaveBeenCalledExactlyOnceWith(5);
      expect(second).toHaveBeenCalledExactlyOnceWith(5);
      unsubscribe(); anotherPage.close();
      transport.emitRoute(routeFor(ct));
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(transport.sent).toHaveLength(0);
    } finally { source.close(); anotherPage.close(); }
  });
});

describe("ControlClient", () => {
  test("sends a control route bound to device, control generation and its own channel", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    expect(client.channelId).toMatch(/^[A-Za-z0-9_:-]{1,96}$/);

    const promise = client.listProjects();
    expect(transport.sent).toHaveLength(1);
    const route = transport.sent[0];
    expect(route).toMatchObject({
      type: "route",
      device_id: DEVICE_ID,
      purpose: "control",
      traffic_class: "control",
      target: { kind: "control", control_runtime_id: CONTROL_RUNTIME_ID },
    });
    const request = decodeControlRequest(route.ct);
    expect(request).toMatchObject({ type: "list_projects", control_version: CONTROL_VERSION, channel_id: client.channelId });
    expect("cursor" in request).toBe(false);

    transport.emitRoute(routeFor(encodeControlResponse(projectsResponse(request))));
    await expect(promise).resolves.toEqual({ items: [{ project_id: PROJECT_ID, name: "Alpha" }] });
  });

  test("round trips start, resume, stop and get_operation_result envelopes", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);

    const startPromise = client.startSlot(PROJECT_ID, "request-start");
    const startRequest = lastRequest(transport);
    expect(startRequest).toMatchObject({
      type: "start_slot",
      control_version: CONTROL_VERSION,
      request_id: "request-start",
      channel_id: client.channelId,
      project_id: PROJECT_ID,
    });
    expect(startRequest).not.toHaveProperty("worktree_id");
    transport.emitRoute(routeFor(encodeControlResponse(operationResponse(startRequest, "start_slot"))));
    await expect(startPromise).resolves.toEqual({ operation: "start_slot", slot: RUNNING_SLOT });

    const resumePromise = client.resumeSlot(SLOT_ID, SESSION_ID, "request-resume");
    const resumeRequest = lastRequest(transport);
    expect(resumeRequest).toMatchObject({
      type: "resume_slot",
      request_id: "request-resume",
      slot_id: SLOT_ID,
      session_id: SESSION_ID,
    });
    transport.emitRoute(routeFor(encodeControlResponse(operationResponse(resumeRequest, "resume_slot"))));
    await expect(resumePromise).resolves.toEqual({ operation: "resume_slot", slot: RUNNING_SLOT });

    const stopPromise = client.stopSlot(SLOT_ID, RUNTIME_INSTANCE_ID);
    const stopRequest = lastRequest(transport);
    expect(stopRequest).toMatchObject({
      type: "stop_slot",
      slot_id: SLOT_ID,
      runtime_instance_id: RUNTIME_INSTANCE_ID,
    });
    expect(stopRequest.request_id).toMatch(/^[A-Za-z0-9_:-]{1,96}$/);
    transport.emitRoute(routeFor(encodeControlResponse(stopResponse(stopRequest))));
    await expect(stopPromise).resolves.toEqual(STOPPED_SLOT);

    const queryPromise = client.getOperationResult("request-start");
    const queryRequest = lastRequest(transport);
    expect(queryRequest).toMatchObject({ type: "get_operation_result", target_request_id: "request-start" });
    expect(queryRequest.request_id).not.toBe("request-start");
    transport.emitRoute(
      routeFor(
        encodeControlResponse({
          type: "get_operation_result_result",
          control_version: CONTROL_VERSION,
          in_reply_to: queryRequest.request_id,
          target_channel_id: queryRequest.channel_id,
          status: "ok",
          result: { operation: "start_slot", slot: RUNNING_SLOT },
        }),
      ),
    );
    await expect(queryPromise).resolves.toEqual({ operation: "start_slot", slot: RUNNING_SLOT });
  });

  test("lists and creates a worktree without starting a slot, then targets the selected identity", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const setup_hook_blob_id = "b".repeat(40);
    const worktree_id = "c".repeat(64);
    const branch = "feature/editor";
    const name = "editor";
    const worktree = { mode: "new-branch", name, branch, base_ref: "main", setup_hook_blob_id } as const;
    const summary: WorktreeSummary = { worktree_id, branch, name, head: "d".repeat(40), status: "idle", locked: false, session_count: 0 };
    const reply = { control_version: CONTROL_VERSION, target_channel_id: client.channelId, status: "ok" } as const;
    const list = client.listWorktrees(PROJECT_ID, "trees:2");
    const query = lastRequest(transport);
    expect(query).toMatchObject({ type: "list_worktrees", project_id: PROJECT_ID, cursor: "trees:2" });
    transport.emitRoute(routeFor(encodeControlResponse({
      ...reply, type: "list_worktrees_result", in_reply_to: query.request_id, result: { items: [], setup_hook_blob_id },
    })));
    await expect(list).resolves.toEqual({ items: [], setup_hook_blob_id });

    const create = client.createWorktree(PROJECT_ID, worktree);
    const creation = lastRequest(transport);
    expect(creation).toMatchObject({ type: "create_worktree", project_id: PROJECT_ID, worktree });
    transport.emitRoute(routeFor(encodeControlResponse({
      ...reply, type: "create_worktree_result", in_reply_to: creation.request_id, result: summary,
    })));
    await expect(create).resolves.toEqual(summary);
    expect(transport.sent).toHaveLength(2);

    const start = client.startSlot(PROJECT_ID, "start-at-tree", worktree_id);
    const request = lastRequest(transport);
    expect(request).toMatchObject({ type: "start_slot", project_id: PROJECT_ID, request_id: "start-at-tree", worktree_id });
    transport.emitRoute(routeFor(encodeControlResponse(operationResponse(request, "start_slot"))));
    const result = { operation: "start_slot", slot: { ...RUNNING_SLOT, workspace: { kind: "worktree", name, available: true, worktree_id } } } as const;
    transport.emitRoute(routeFor(encodeControlResponse({ ...reply, type: "start_slot_result", in_reply_to: request.request_id, result })));
    await expect(start).resolves.toEqual(result);
  });

  test("removal echoes only the confirmed identity, head, branch and independent deletion flag", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const worktree_id = "a".repeat(64);
    const head = "b".repeat(40);
    const tree: WorktreeSummary = { worktree_id, name: "test", head, status: "idle", session_count: 2, locked: false };
    for (const branch of [undefined, "topic", "other"]) {
      const deleteBranch = branch === "other";
      const target = branch === undefined ? tree : { ...tree, branch };
      const removal = client.removeWorktree(PROJECT_ID, target, deleteBranch);
      const request = lastRequest(transport);
      expect(request).toEqual({
        control_version: CONTROL_VERSION, request_id: request.request_id, channel_id: client.channelId,
        type: "remove_worktree", project_id: PROJECT_ID, worktree_id, head, ...(branch ? { branch } : {}),
        confirmed: true, delete_branch: deleteBranch,
      });
      const reply = {
        control_version: CONTROL_VERSION, target_channel_id: client.channelId, in_reply_to: request.request_id,
        type: "remove_worktree_result", status: "ok",
      } as const;
      const result = { worktree_id, branch_status: !branch ? "not-applicable" : deleteBranch ? "failed" : "preserved" } as const;
      transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result: { ...result, worktree_id: "c".repeat(64) } })));
      transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result })));
      await expect(removal).resolves.toEqual(result);
    }
  });

  test("history only accepts its requested session and current generation", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const read = client.readSessionHistory(SLOT_ID, SESSION_ID, { cursor: "history:3" });
    const request = lastRequest(transport);
    expect(request).toMatchObject({ type: "read_session_history", slot_id: SLOT_ID, session_id: SESSION_ID, cursor: "history:3" });
    const reply = {
      control_version: CONTROL_VERSION, target_channel_id: client.channelId, in_reply_to: request.request_id,
      type: "read_session_history_result", status: "ok",
    } as const;
    const result = { slot_id: SLOT_ID, session_id: SESSION_ID, snapshot_id: "now", head_seq: 0, start_seq: 0, end_seq: 0, leaf_id: null, events: [], fragments: [] };
    transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result: { ...result, slot_id: SESSION_ID } })));
    transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result: { ...result, checkpoint_match: true } })));
    transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result: { ...result, session_id: SLOT_ID } })));
    transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result: { ...result, snapshot_id: "wrong" } }), {
      target: { kind: "control", control_runtime_id: OTHER_CONTROL_RUNTIME_ID },
    }));
    transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result })));
    await expect(read).resolves.toEqual(result);
    expect(transport.sent).toHaveLength(1);
  });

  test("history verification binds the slot, checkpoint and original snapshot; cancellation drops pending reads", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const controller = new AbortController();
    const checkpoint = { event_seq: 5, event_id: "last" };
    const read = client.readSessionHistory(SLOT_ID, SESSION_ID, { anchor_seq: 9, checkpoint }, controller.signal);
    expect(lastRequest(transport)).toMatchObject({ anchor_seq: 9, checkpoint });
    controller.abort();
    await expect(read).rejects.toMatchObject({ code: "cancelled" });
    await expect(client.verifySessionHistory(SLOT_ID, SESSION_ID, checkpoint, undefined, controller.signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(transport.sent).toHaveLength(1);
    const check = client.verifySessionHistory(SLOT_ID, SESSION_ID, checkpoint, "now");
    const request = lastRequest(transport);
    expect(request).toMatchObject({ type: "verify_session_history", checkpoint, snapshot_id: "now" });
    const reply = { control_version: CONTROL_VERSION, target_channel_id: client.channelId, in_reply_to: request.request_id,
      type: "verify_session_history_result", status: "ok" } as const;
    const result = { slot_id: SLOT_ID, session_id: SESSION_ID, snapshot_id: "now", head_seq: 9, valid_for_ms: 5000 };
    for (const override of [{ head_seq: 4 }, { slot_id: SESSION_ID }, { snapshot_id: "wrong" }, {}]) {
      transport.emitRoute(routeFor(encodeControlResponse({ ...reply, result: { ...result, ...override } })));
    }
    const proof = await check;
    expect(proof).toEqual({ ...result, valid_for_ms: expect.any(Number) });
    expect(proof.valid_for_ms).toBeGreaterThan(0);
    expect(proof.valid_for_ms).toBeLessThanOrEqual(result.valid_for_ms);
    client.close();
  });

  test("worktree requests reject invalid targets before routing and preserve confirmed failure codes", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    await expect(client.startSlot(PROJECT_ID, "target", "/repo")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.listWorktrees(PROJECT_ID, "path/to/tree")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.readSessionHistory(SLOT_ID, "bad-session")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.readSessionHistory(SLOT_ID, SESSION_ID, { cursor: "bad cursor" })).rejects.toMatchObject({ code: "invalid" });
    const worktree = { mode: "existing-branch", name: "sample", branch: "topic" } as const;
    await expect(client.createWorktree(PROJECT_ID, { ...worktree, setup_hook_blob_id: "yes" })).rejects.toMatchObject({ code: "invalid" });
    expect(transport.sent).toHaveLength(0);
    const create = client.createWorktree(PROJECT_ID, worktree);
    const request = lastRequest(transport);
    transport.emitRoute(routeFor(encodeControlResponse({
      type: "create_worktree_result", control_version: CONTROL_VERSION, target_channel_id: client.channelId,
      in_reply_to: request.request_id, status: "error", error: { code: "worktree_setup_required" },
    })));
    await expect(create).rejects.toBeInstanceOf(ControlResponseError);
    await expect(create).rejects.toMatchObject({ code: "worktree_setup_required" });
    expect(transport.sent).toHaveLength(1);
  });

  test("round trips the three launch catalog requests on the existing control channel", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const model: LaunchWireModel = {
      provider: "pm", id: "group/model", name: "Model", reasoning: true, context_window: 16_384, vision: false,
      available_thinking_levels: ["off", "medium"], thinking_level: "medium", channel: { kind: "api_key", name: "Team key" },
    };
    const nextCursor = "catalog_v1:2-snapshot";
    const commandPage = { commands: [{ name: "review", source: "skill", description: "核对变更\n列出问题" }],
      next_cursor: "commands_v1:1-snapshot", truncated: true } satisfies Awaited<ReturnType<ControlClient["listProjectCommands"]>>;
    const metadata = { default_model: model, thinking_level: "medium" as const, has_commands: true };
    const inspect = client.inspectProjectLaunch(PROJECT_ID);
    const modelPage = client.listProjectModels(PROJECT_ID);
    const commands = client.listProjectCommands(PROJECT_ID);
    const [inspectRequest, modelsRequest, commandsRequest] = transport.sent.map((route) => decodeControlRequest(route.ct));
    const common = { channel_id: client.channelId, control_version: CONTROL_VERSION, project_id: PROJECT_ID };
    expect(inspectRequest).toMatchObject({ ...common, type: "inspect_project_launch" });
    expect(inspectRequest).not.toHaveProperty("worktree_id");
    expect(modelsRequest).toMatchObject({ ...common, type: "list_project_models" });
    expect(modelsRequest).not.toHaveProperty("cursor");
    expect(commandsRequest).toMatchObject({ ...common, type: "list_project_commands" });
    expect(commandsRequest).not.toHaveProperty("cursor");
    expect(new Set([inspectRequest.request_id, modelsRequest.request_id, commandsRequest.request_id]).size).toBe(3);

    const reply = { control_version: CONTROL_VERSION, target_channel_id: client.channelId, status: "ok" as const };
    transport.emitRoute(routeFor(encodeControlResponse({
      ...reply, type: "list_project_commands_result", in_reply_to: commandsRequest.request_id, result: commandPage,
    })));
    transport.emitRoute(routeFor(encodeControlResponse({
      ...reply, type: "list_project_models_result", in_reply_to: modelsRequest.request_id,
      result: { items: [model], next_cursor: nextCursor },
    })));
    transport.emitRoute(routeFor(encodeControlResponse({
      ...reply, type: "inspect_project_launch_result", in_reply_to: inspectRequest.request_id, result: metadata,
    })));
    await expect(inspect).resolves.toEqual(metadata);
    await expect(modelPage).resolves.toEqual({ items: [model], next_cursor: nextCursor });
    await expect(commands).resolves.toEqual(commandPage);

    const nextCommands = client.listProjectCommands(PROJECT_ID, commandPage.next_cursor);
    const nextCommandsRequest = lastRequest(transport);
    expect(nextCommandsRequest).toMatchObject({ ...common, type: "list_project_commands", cursor: commandPage.next_cursor });
    const lastCommandPage = { commands: [{ name: "sample", source: "prompt" as const }], truncated: true };
    transport.emitRoute(routeFor(encodeControlResponse({
      ...reply, type: "list_project_commands_result", in_reply_to: nextCommandsRequest.request_id, result: lastCommandPage,
    })));
    await expect(nextCommands).resolves.toEqual(lastCommandPage);

    const nextPage = client.listProjectModels(PROJECT_ID, nextCursor);
    const nextRequest = lastRequest(transport);
    expect(nextRequest).toMatchObject({ ...common, type: "list_project_models", cursor: nextCursor });
    transport.emitRoute(routeFor(encodeControlResponse({
      ...reply, type: "list_project_models_result", in_reply_to: nextRequest.request_id,
      status: "error", error: { code: "invalid_cursor" },
    })));
    await expect(nextPage).rejects.toBeInstanceOf(ControlResponseError);
    await expect(nextPage).rejects.toMatchObject({ code: "invalid_cursor" });
    expect(transport.sent).toHaveLength(5);
  });

  test("routes a worktree launch preview with its provider selection", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const selection = { groupId: PROJECT_ID, revision: "a".repeat(64) };
    const worktreeId = "b".repeat(64);
    const inspect = client.inspectProjectLaunch(PROJECT_ID, selection, worktreeId);
    const request = lastRequest(transport);
    expect(request).toMatchObject({ type: "inspect_project_launch", project_id: PROJECT_ID,
      worktree_id: worktreeId, provider_selection: selection });
    const result = { has_commands: false, branch: "feature/preview", provider_selection: selection,
      provider_preview: { groupName: "Team", imageAccount: "Images" },
      default_model: { provider: "pm", id: "chosen", name: "Chosen", reasoning: true, context_window: 16_384,
        vision: false, available_thinking_levels: ["medium"], thinking_level: "medium",
        channel: { kind: "codex", name: "Account" } } } satisfies Awaited<ReturnType<ControlClient["inspectProjectLaunch"]>>;
    transport.emitRoute(routeFor(encodeControlResponse({
      control_version: CONTROL_VERSION, target_channel_id: client.channelId, type: "inspect_project_launch_result",
      in_reply_to: request.request_id, status: "ok", result,
    })));
    await expect(inspect).resolves.toEqual(result);
  });

  test("rejects malformed launch ids and cursor tokens before routing", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    await expect(client.inspectProjectLaunch("bad-project")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.inspectProjectLaunch(PROJECT_ID, undefined, "/home/project")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.listProjectModels("bad-project")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.listProjectCommands("bad-project")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.listProjectModels(PROJECT_ID, "bad cursor")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.listProjectCommands(PROJECT_ID, "bad cursor")).rejects.toMatchObject({ code: "invalid" });
    expect(transport.sent).toHaveLength(0);
  });

  test("keeps two channels of the same owner isolated", async () => {
    const transport = new FakeTransport();
    const first = createClient(transport);
    const second = createClient(transport, { channelId: "channel-second" });
    expect(first.channelId).not.toBe(second.channelId);

    const firstPromise = first.listProjects();
    const firstRequest = lastRequest(transport);
    const secondPromise = second.listProjects();
    const secondRequest = lastRequest(transport);

    let firstSettled = false;
    firstPromise.then(
      () => {
        firstSettled = true;
      },
      () => {
        firstSettled = true;
      },
    );
    // 同 Owner 的另一标签即使拿到同 request ID，也不能用别的 target_channel_id 结算。
    transport.emitRoute(
      routeFor(
        encodeControlResponse(projectsResponse(firstRequest, { target_channel_id: second.channelId })),
      ),
    );
    await flushMicrotasks();
    expect(firstSettled).toBe(false);

    transport.emitRoute(routeFor(encodeControlResponse(projectsResponse(firstRequest))));
    await expect(firstPromise).resolves.toBeDefined();
    transport.emitRoute(routeFor(encodeControlResponse(projectsResponse(secondRequest))));
    await expect(secondPromise).resolves.toBeDefined();
  });

  test("ignores responses whose five bindings or owner do not match", async () => {
    const mismatchCases: Array<[string, (request: ControlRequest) => RouteToOwner]> = [
      [
        "device",
        (request) => routeFor(encodeControlResponse(projectsResponse(request)), { device_id: OTHER_DEVICE_ID }),
      ],
      [
        "control generation",
        (request) =>
          routeFor(encodeControlResponse(projectsResponse(request)), {
            target: { kind: "control", control_runtime_id: OTHER_CONTROL_RUNTIME_ID },
          }),
      ],
      [
        "target owner",
        (request) => routeFor(encodeControlResponse(projectsResponse(request)), { target_owner_id: "owner-other" }),
      ],
      [
        "channel",
        (request) =>
          routeFor(encodeControlResponse(projectsResponse(request, { target_channel_id: "channel-other" }))),
      ],
      [
        "request",
        (request) => routeFor(encodeControlResponse(projectsResponse(request, { in_reply_to: "request-other" }))),
      ],
      ["expected type", (request) => routeFor(encodeControlResponse(slotsResponse(request)))],
      [
        "purpose",
        (request) => routeFor(encodeControlResponse(projectsResponse(request)), { purpose: "pairing" }),
      ],
      [
        "target kind",
        (request) =>
          routeFor(encodeControlResponse(projectsResponse(request)), {
            purpose: "session",
            target: { kind: "session", endpoint_id: SLOT_ID, runtime_instance_id: RUNTIME_INSTANCE_ID },
          }),
      ],
    ];

    for (const [binding, craft] of mismatchCases) {
      const transport = new FakeTransport();
      const client = createClient(transport);
      const promise = client.listProjects();
      const request = lastRequest(transport);
      let settled = false;
      promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      transport.emitRoute(craft(request));
      await flushMicrotasks();
      expect(settled, `${binding} mismatch must be discarded`).toBe(false);

      transport.emitRoute(routeFor(encodeControlResponse(projectsResponse(request))));
      await expect(promise, `${binding} mismatch must not poison pending`).resolves.toBeDefined();
    }
  });

  test("drops malformed and non-codec payloads without settling", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const promise = client.listProjects();
    const request = lastRequest(transport);

    let settled = false;
    promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    transport.emitRoute(routeFor("not-base64-ct"));
    transport.emitRoute(routeFor("bm90IGpzb24="));
    transport.emitRoute(routeFor("AAAA"));
    await flushMicrotasks();
    expect(settled).toBe(false);

    transport.emitRoute(routeFor(encodeControlResponse(projectsResponse(request)), { delivery_id: "delivery-3" }));
    await expect(promise).resolves.toBeDefined();
  });

  test("passes cursors through and rejects an invalid cursor before sending", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);

    const promise = client.listProjects(PROJECT_ID);
    const request = lastRequest(transport);
    expect(request).toMatchObject({ type: "list_projects", cursor: PROJECT_ID });
    transport.emitRoute(
      routeFor(
        encodeControlResponse({
          type: "list_projects_result",
          control_version: CONTROL_VERSION,
          in_reply_to: request.request_id,
          target_channel_id: request.channel_id,
          status: "ok",
          result: { items: [], next_cursor: NEXT_CURSOR },
        }),
      ),
    );
    await expect(promise).resolves.toEqual({ items: [], next_cursor: NEXT_CURSOR });

    const slotCursor = `1:1733820000000:${NEXT_CURSOR}`;
    const slots = client.listSlots(slotCursor);
    const slotRequest = lastRequest(transport);
    expect(slotRequest).toMatchObject({ type: "list_slots", cursor: slotCursor });
    transport.emitRoute(routeFor(encodeControlResponse({
      type: "list_slots_result", control_version: CONTROL_VERSION,
      in_reply_to: slotRequest.request_id, target_channel_id: slotRequest.channel_id,
      status: "ok", result: { items: [] },
    })));
    await expect(slots).resolves.toEqual({ items: [] });

    await expect(client.listProjects("not-a-uuid")).rejects.toMatchObject({ name: "ControlClientError", code: "invalid" });
    await expect(client.listSlots("bad/cursor")).rejects.toMatchObject({ name: "ControlClientError", code: "invalid" });
    expect(transport.sent).toHaveLength(2);
  });

  test("matches the pin target and desired state, and routes invalidations only to the correct reader", async () => {
    const transport = new FakeTransport();
    const changed = vi.fn();
    const client = new ControlClient({ relay: transport, deviceId: DEVICE_ID, controlRuntimeId: CONTROL_RUNTIME_ID, onPinsChanged: changed });
    const promise = client.setSessionPin(SLOT_ID, SESSION_ID, true);
    const request = lastRequest(transport);
    const target = { slot_id: SLOT_ID, session_id: SESSION_ID };
    expect(request).toMatchObject({ ...target, type: "set_session_pin", pinned: true });
    const event = { type: "session_pins_changed", control_version: CONTROL_VERSION } as const;
    transport.emitRoute(routeFor(encodeControlEvent({ ...event, except_channel_id: client.channelId })));
    transport.emitRoute(routeFor(encodeControlEvent(event), { target_owner_id: OTHER_DEVICE_ID }));
    transport.emitRoute(routeFor(encodeControlEvent(event), { device_id: OTHER_DEVICE_ID }));
    transport.emitRoute(routeFor(encodeControlEvent(event), { target: { kind: "control", control_runtime_id: OTHER_CONTROL_RUNTIME_ID } }));
    expect(changed).not.toHaveBeenCalled();
    transport.emitRoute(routeFor(encodeControlEvent(event)));
    transport.emitRoute(routeFor(encodeControlEvent({ ...event, except_channel_id: "another" })));
    expect(changed).toHaveBeenCalledTimes(2);
    const reply = (result: typeof target & { pinned_at?: number }) => transport.emitRoute(routeFor(encodeControlResponse({
      type: "set_session_pin_result", control_version: CONTROL_VERSION, in_reply_to: request.request_id,
      target_channel_id: request.channel_id, status: "ok", result,
    })));
    reply({ ...target, slot_id: NEXT_CURSOR, pinned_at: 1 });
    reply({ ...target, session_id: NEXT_CURSOR, pinned_at: 1 });
    reply(target);
    reply({ ...target, pinned_at: 2 });
    await expect(promise).resolves.toEqual({ ...target, pinned_at: 2 });
    client.close();
    transport.emitRoute(routeFor(encodeControlEvent(event)));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(transport.sent).toHaveLength(1);
  });

  test("reads specific slot IDs without advancing the list cursor", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const promise = client.listSlotsById([PROJECT_ID]);
    const request = lastRequest(transport);
    expect(request).toMatchObject({ type: "list_slots", slot_ids: [PROJECT_ID] });
    expect(request).not.toHaveProperty("cursor");
    transport.emitRoute(routeFor(encodeControlResponse({
      type: "list_slots_result", control_version: CONTROL_VERSION,
      in_reply_to: request.request_id, target_channel_id: request.channel_id,
      status: "ok", result: { items: [] },
    })));
    await expect(promise).resolves.toEqual({ items: [] });
    await expect(client.listSlotsById([PROJECT_ID, PROJECT_ID])).rejects.toMatchObject({ code: "invalid" });
    expect(transport.sent).toHaveLength(1);
  });

  test("maps protocol error responses to their code", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const promise = client.startSlot(PROJECT_ID, "request-active");
    const request = lastRequest(transport);
    const expectation = expect(promise).rejects.toMatchObject({ name: "ControlClientError", code: "slot_active" });
    transport.emitRoute(routeFor(encodeControlResponse(errorResponse(request, "slot_active"))));
    await expectation;
  });

  test("times out pending requests without resending them", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const client = createClient(transport);
      const promise = client.listProjects();
      const expectation = expect(promise).rejects.toMatchObject({ name: "ControlClientError", code: "timeout" });
      await vi.advanceTimersByTimeAsync(DEFAULT_CONTROL_TIMEOUT_MS - 1);
      expect(transport.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expectation;
      expect(transport.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("gives start and resume the complete worktree, shutdown and two-stage startup window without retrying", async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const start = client.startSlot(PROJECT_ID, "launch-start");
      const request = lastRequest(transport);
      const resume = client.resumeSlot(SLOT_ID, SESSION_ID, "launch-resume");
      const expired = expect(resume).rejects.toMatchObject({ code: "timeout" });
      const other = expect(client.listProjects()).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(DEFAULT_CONTROL_TIMEOUT_MS);
      await other;
      // 派生工作树比直接启动多等一次投递回执，不得借用规划或就绪的预算。
      expect(SHELL_INIT_TIMEOUT_MS).toBe(10_000);
      expect(WORKER_START_PHASE_TIMEOUT_MS).toBe(20_000);
      expect(SLOT_LAUNCH_TIMEOUT_MS).toBe(230_000);
      expect(WORKTREE_CREATE_REPLY_TIMEOUT_MS).toBe(SLOT_LAUNCH_TIMEOUT_MS + WORKER_START_PHASE_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(SLOT_LAUNCH_TIMEOUT_MS - DEFAULT_CONTROL_TIMEOUT_MS - 1);
      transport.emitRoute(routeFor(encodeControlResponse(operationResponse(request, "start_slot"))));
      await expect(start).resolves.toMatchObject({ operation: "start_slot" });
      await vi.advanceTimersByTimeAsync(1);
      await expired;
      expect(transport.sent).toHaveLength(3);
    } finally { client.close(); vi.useRealTimers(); }
  });

  const lifecycleRequests: { name: string; timeoutMs: number; send: (client: ControlClient) => Promise<unknown> }[] = [
    { name: "create worktree", timeoutMs: 95_000, send: client => client.createWorktree(PROJECT_ID, { mode: "new-branch", name: "slow", branch: "feat/slow", base_ref: "HEAD" }) },
    { name: "remove worktree", timeoutMs: 165_000, send: client => client.removeWorktree(PROJECT_ID, {
      worktree_id: "c".repeat(64), name: "slow", head: "d".repeat(40), status: "idle", locked: false, session_count: 1,
    }, false) },
    { name: "stop slot", timeoutMs: 70_000, send: client => client.stopSlot(SLOT_ID, RUNTIME_INSTANCE_ID) },
    { name: "list slots", timeoutMs: 170_000, send: client => client.listSlots() },
    { name: "read slots by id", timeoutMs: 170_000, send: client => client.listSlotsById([SLOT_ID]) },
  ];

  test.each(lifecycleRequests)("waits for the complete $name budget, accepts late results and never resends", async ({ timeoutMs, send }) => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = createClient(transport);
    try {
      const late = send(client);
      const request = lastRequest(transport);
      const accepted = expect(late).rejects.toMatchObject({ code: "stale" });
      const expired = expect(send(client)).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(transport.sent).toHaveLength(2);
      transport.emitRoute(routeFor(encodeControlResponse(errorResponse(request, "stale"))));
      await accepted;
      await vi.advanceTimersByTimeAsync(1);
      await expired;
      expect(transport.sent).toHaveLength(2);
    } finally { client.close(); vi.useRealTimers(); }
  });

  test("keeps ordinary worktree reads at 15 seconds and honors an explicit timeout for lifecycle requests", async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = createClient(transport);
    const overridden = createClient(transport, { timeoutMs: 100 });
    try {
      const short = expect(overridden.stopSlot(SLOT_ID, RUNTIME_INSTANCE_ID)).rejects.toMatchObject({ code: "timeout" });
      const ordinary = expect(client.listWorktrees(PROJECT_ID)).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(100);
      await short;
      await vi.advanceTimersByTimeAsync(DEFAULT_CONTROL_TIMEOUT_MS - 100);
      await ordinary;
      expect(transport.sent).toHaveLength(2);
    } finally { client.close(); overridden.close(); vi.useRealTimers(); }
  });

  test("rejects pending requests on close and refuses further work", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const promise = client.listProjects();
    const expectation = expect(promise).rejects.toMatchObject({ name: "ControlClientError", code: "closed" });
    client.close();
    client.close();
    await expectation;
    await expect(client.listProjects()).rejects.toMatchObject({ code: "closed" });
    expect(transport.listenerCounts()).toEqual({ route: 0, state: 0 });
    transport.emitRoute(routeFor("ignored"));
  });

  test("clears pending with stale when the relay leaves open state and never resends", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const promise = client.listProjects();
    const expectation = expect(promise).rejects.toMatchObject({ name: "ControlClientError", code: "stale" });
    transport.setState("closed");
    await expectation;
    expect(transport.sent).toHaveLength(1);
    transport.setState("open");
    expect(transport.sent).toHaveLength(1);
  });

  test("rejects with offline when the relay is not open or refuses the route", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    transport.state = "connecting";
    await expect(client.listProjects()).rejects.toMatchObject({ name: "ControlClientError", code: "offline" });
    expect(transport.sent).toHaveLength(0);

    transport.state = "open";
    transport.accept = false;
    await expect(client.listProjects()).rejects.toMatchObject({ code: "offline" });
    expect(transport.sent).toHaveLength(0);

    transport.accept = true;
    const promise = client.listProjects();
    const request = lastRequest(transport);
    transport.emitRoute(routeFor(encodeControlResponse(projectsResponse(request))));
    await expect(promise).resolves.toBeDefined();
  });

  test("caps pending requests and rejects a duplicate pending request id", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const client = createClient(transport);
      const promises: Array<Promise<unknown>> = [];
      for (let index = 0; index < MAX_PENDING_CONTROL_REQUESTS; index += 1) promises.push(client.listProjects());
      await expect(client.listProjects()).rejects.toMatchObject({ name: "ControlClientError", code: "busy" });
      expect(transport.sent).toHaveLength(MAX_PENDING_CONTROL_REQUESTS);

      await expect(client.startSlot(PROJECT_ID, "request-overflow")).rejects.toMatchObject({ code: "busy" });
      client.close();
      await Promise.allSettled(promises);
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects duplicate in-flight request ids and caller-supplied invalid ids", async () => {
    const transport = new FakeTransport();
    const client = createClient(transport);
    const first = client.startSlot(PROJECT_ID, "request-stable");
    const duplicate = client.startSlot(PROJECT_ID, "request-stable");
    const duplicateExpectation = expect(duplicate).rejects.toMatchObject({ code: "busy" });
    const request = lastRequest(transport);
    transport.emitRoute(routeFor(encodeControlResponse(operationResponse(request, "start_slot"))));
    await expect(first).resolves.toBeDefined();
    await duplicateExpectation;

    await expect(client.startSlot("not-a-uuid", "request-invalid")).rejects.toMatchObject({ code: "invalid" });
    await expect(client.startSlot(PROJECT_ID, "bad id")).rejects.toMatchObject({ code: "invalid" });
    expect(transport.sent).toHaveLength(1);
  });
});
