import { useLayoutEffect } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { CONTROL_VERSION, decodeControlRequest, encodeControlResponse, type ControlRequest, type ControlResponse, type SlotSummary } from "@pi-air/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import type { DiscoveredDevice } from "../pi-air/device-discovery";
import { DEFAULT_CONTROL_TIMEOUT_MS, SLOT_LAUNCH_TIMEOUT_MS } from "../control/control-client";
import type { PendingOperation } from "../control/operation-ledger";
import { useSessionLauncher, type SessionControlErrorCode, type SessionLauncher } from "./use-session-launcher";
import { useUnifiedSessions, type UnifiedSessions } from "./use-unified-sessions";

const identity = (n: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(n)));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DEVICE = identity(1), SECOND_DEVICE = identity(2), OWNER = identity(3), SECOND_OWNER = identity(4);
const CONTROL = uuid(1), REPLACEMENT_CONTROL = uuid(2), PROJECT = uuid(3), OTHER_PROJECT = uuid(4);
const SLOT = uuid(5), SESSION = uuid(6), WORKER = uuid(7), OTHER_SESSION = uuid(8);
const STOPPED: SlotSummary = { slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state: "stopped" };
const READY: SlotSummary = { ...STOPPED, state: "ready", runtime_instance_id: WORKER };
const DEVICES = [{ deviceId: DEVICE }, { deviceId: SECOND_DEVICE }];
const HISTORIES = [] as const;
const discovery = (deviceId = DEVICE, controlRuntimeId = CONTROL): DiscoveredDevice => ({ deviceId, controlRuntimeId, endpoints: [] });

type Sent = { route: OwnerRoute; request: ControlRequest };
type ResponseHeader = "control_version" | "in_reply_to" | "target_channel_id";
type WithoutHeader<T> = T extends ControlResponse ? Omit<T, ResponseHeader> : never;
type ResponseBody = WithoutHeader<ControlResponse>;

class ProbeRelay {
  state = "open";
  readonly sent: Sent[] = [];
  readSlots: SlotSummary[] | null = [];
  private readonly routes = new Set<(route: RouteToOwner) => void>();
  private readonly states = new Set<(state: string) => void>();

  constructor(readonly ownerId = OWNER) {}

  on(event: "route", listener: (route: RouteToOwner) => void): () => void;
  on(event: "state", listener: (state: string) => void): () => void;
  on(event: "route" | "state", listener: ((route: RouteToOwner) => void) | ((state: string) => void)): () => void {
    if (event === "route") {
      const callback = listener as (route: RouteToOwner) => void;
      this.routes.add(callback);
      return () => { this.routes.delete(callback); };
    }
    const callback = listener as (state: string) => void;
    this.states.add(callback);
    return () => { this.states.delete(callback); };
  }

  sendRoute(route: OwnerRoute): boolean {
    const request = decodeControlRequest(route.ct);
    const sent = { route, request };
    this.sent.push(sent);
    if (request.type === "list_projects") this.reply(sent, { type: "list_projects_result", status: "ok", result: { items: [{ project_id: PROJECT, name: "Demo" }] } });
    if (request.type === "list_slots" && this.readSlots !== null) this.reply(sent, { type: "list_slots_result", status: "ok", result: { items: this.readSlots } });
    return true;
  }

  requests(type: ControlRequest["type"]): Sent[] { return this.sent.filter(({ request }) => request.type === type); }

  setState(state: string): void {
    this.state = state;
    // 新建或关闭客户端可以更改监听集合，模拟正常的固定事件批次。
    for (const listener of [...this.states]) listener(state);
  }

  reply({ route, request }: Sent, body: ResponseBody, overrides: Partial<RouteToOwner> = {}): void {
    const response: ControlResponse = { ...body, control_version: CONTROL_VERSION, in_reply_to: request.request_id, target_channel_id: request.channel_id };
    const reply: RouteToOwner = { ...route, target_owner_id: this.ownerId, delivery_id: crypto.randomUUID(), ct: encodeControlResponse(response), ...overrides };
    for (const listener of [...this.routes]) listener(reply);
  }
}

type HarnessOptions = {
  relay: ProbeRelay | null;
  ownerId: string | null;
  devices: readonly { deviceId: string }[];
  discovered: readonly DiscoveredDevice[];
};
type HarnessResult = { launcher: SessionLauncher; reader: UnifiedSessions };

async function mount(options: Partial<HarnessOptions> = {}, refresh?: (deviceId: string) => Promise<void>) {
  const onError = vi.fn();
  const onSettledFailure = vi.fn<(deviceId: string, requestId: string, error: SessionControlErrorCode) => PendingOperation[]>(pending);
  const relay = new ProbeRelay();
  let props: HarnessOptions = { relay, ownerId: OWNER, devices: DEVICES, discovered: [discovery()], ...options };
  let latest!: HarnessResult;
  function Harness({ relay, ownerId, devices, discovered }: HarnessOptions) {
    const reader = useUnifiedSessions({ relay, devices, onlineDevices: new Map(discovered.map((item) => [item.deviceId, item])), histories: HISTORIES });
    const launcher = useSessionLauncher({ ownerId, deviceIds: devices.map((device) => device.deviceId), getControlClient: reader.getControlClient,
      refresh: refresh ?? reader.refresh, onError, onSettledFailure });
    useLayoutEffect(() => { latest = { launcher, reader }; }, [launcher, reader]);
    return null;
  }
  const screen = await render(<Harness {...props} />);
  return {
    relay: props.relay ?? relay,
    onError,
    onSettledFailure,
    get: () => latest,
    unmount: () => screen.unmount(),
    update: async (next: Partial<HarnessOptions>) => {
      props = { ...props, ...next };
      await screen.rerender(<Harness {...props} />);
    },
  };
}

const legacyKey = "pi-air-control-operations";
function pending(): PendingOperation[] {
  const raw = window.sessionStorage.getItem(`${legacyKey}:${OWNER}`);
  return raw ? JSON.parse(raw).operations : [];
}

beforeEach(() => { window.sessionStorage.clear(); });

test("uses the existing reader channel, admits a same-tick start once, and does not wait for list refresh", async () => {
  const app = await mount({ discovered: [discovery(), discovery(SECOND_DEVICE)] });
  const { relay } = app;
  await vi.waitFor(() => expect(app.get().reader.deviceReads.get(DEVICE)?.controlReady).toBe(true));
  const getClient = app.get().reader.getControlClient;
  const client = getClient(DEVICE);
  const starting = app.get().launcher.start(DEVICE, PROJECT);
  const repeated = app.get().launcher.start(DEVICE, PROJECT);
  const parallel = app.get().launcher.start(SECOND_DEVICE, PROJECT);
  const [first, otherComputer] = relay.requests("start_slot");
  expect(relay.requests("start_slot")).toHaveLength(2);
  expect(relay.requests("get_operation_result")).toHaveLength(0);
  expect(otherComputer.route.device_id).toBe(SECOND_DEVICE);
  expect(first.request.channel_id).toBe(client?.channelId);
  expect(first.request.channel_id).toBe(relay.requests("list_slots")[0].request.channel_id);
  await expect(repeated).resolves.toBeNull();
  await vi.waitFor(() => expect(app.get().launcher.busy).toBe(true));

  const result = { type: "start_slot_result", status: "ok", result: { operation: "start_slot", slot: READY } } as const;
  relay.reply(first, result, { target_owner_id: SECOND_OWNER });
  expect(pending()).toHaveLength(2);
  relay.readSlots = null;
  relay.reply(first, result);
  relay.reply(otherComputer, result);
  await expect(starting).resolves.toEqual(READY);
  await expect(parallel).resolves.toEqual(READY);
  await vi.waitFor(() => {
    expect(app.get().launcher.busy).toBe(false);
    expect(pending()).toHaveLength(0);
    expect(app.get().reader.deviceReads.get(DEVICE)?.slotsLoading).toBe(true);
  });
  expect(app.get().reader.getControlClient).toBe(getClient);
  expect(getClient(DEVICE)).toBe(client);
});

test("binds worktree starts and resumes to the requested tree, and only settles a matching receipt or direct refusal", async () => {
  const app = await mount();
  const { relay } = app;
  const workspace = { kind: "worktree" as const, name: "feature", available: true, worktree_id: "a".repeat(64) };
  const ready = { ...READY, workspace };
  const launcher = app.get().launcher;
  const progress = vi.fn();
  const start = launcher.start(DEVICE, PROJECT, progress, workspace.worktree_id);
  const main = launcher.start(DEVICE, PROJECT);
  const [requested, normal] = relay.requests("start_slot");
  expect(requested.request).toMatchObject({ worktree_id: workspace.worktree_id });
  expect(normal.request).not.toHaveProperty("worktree_id");
  relay.reply(requested, { type: "start_slot_result", status: "ok", result: { operation: "start_slot", slot: READY } });
  relay.reply(normal, { type: "start_slot_result", status: "ok", result: { operation: "start_slot", slot: ready } });
  await Promise.resolve();
  expect(progress).toHaveBeenCalledExactlyOnceWith(requested.request.request_id);
  expect(pending()).toHaveLength(2);
  relay.reply(requested, { type: "start_slot_result", status: "ok", result: { operation: "start_slot", slot: ready } });
  relay.reply(normal, { type: "start_slot_result", status: "error", error: { code: "unauthorized" } });
  await expect(start).resolves.toEqual(ready);
  await expect(main).resolves.toBeNull();
  expect(pending()).toHaveLength(1);
  const refused = launcher.start(DEVICE, PROJECT, progress, workspace.worktree_id);
  relay.reply(relay.requests("start_slot")[2], { type: "start_slot_result", status: "error", error: { code: "slot_active" } });
  await expect(refused).resolves.toBeNull();
  expect(progress).toHaveBeenLastCalledWith(null, "slot_active");
  expect(pending()).toHaveLength(1);
  const resume = launcher.resume(DEVICE, { ...STOPPED, workspace: { ...workspace, busy: true } });
  expect(relay.requests("resume_slot")[0].request).toMatchObject({ slot_id: SLOT, session_id: SESSION });
  relay.reply(relay.requests("resume_slot")[0], { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
  await expect(resume).resolves.toBeNull();
  expect(pending()).toHaveLength(2);
  await app.unmount();
});

test("a busy worktree resume returns only its matching direct success", async () => {
  const app = await mount();
  const { relay } = app;
  const workspace = { kind: "worktree" as const, name: "feature", available: true, busy: true, worktree_id: "a".repeat(64) };
  const resuming = app.get().launcher.resume(DEVICE, { ...STOPPED, workspace });
  const [sent] = relay.requests("resume_slot");
  const ready = { ...READY, workspace };
  relay.reply(sent, { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: ready } });
  await expect(resuming).resolves.toEqual(ready);
  expect(relay.requests("get_operation_result")).toHaveLength(0);
  expect(relay.requests("resume_slot")).toHaveLength(1);
  expect(pending()).toHaveLength(0);
});

test("reload and reconnect silently check the original Owner's request once per channel, without a new start", async () => {
  const initial = await mount();
  const start = initial.get().launcher.start(DEVICE, PROJECT);
  const [original] = initial.relay.requests("start_slot");
  window.sessionStorage.setItem(legacyKey, "legacy storage is not part of the owner ledger");
  const [saved] = pending();
  expect(saved.requestId).toBe(original.request.request_id);
  await initial.unmount();
  await expect(start).resolves.toBeNull();

  const app = await mount({ relay: null, discovered: [] });
  expect(pending()).toEqual([saved]);
  expect(app.get().reader.getControlClient(DEVICE)).toBeNull();
  expect(app.relay.sent).toHaveLength(0);
  const otherRelay = new ProbeRelay(SECOND_OWNER);
  await app.update({ ownerId: SECOND_OWNER, relay: otherRelay, discovered: [discovery()] });
  expect(otherRelay.requests("get_operation_result")).toHaveLength(0);

  const relay = app.relay;
  await app.update({ ownerId: OWNER, relay, discovered: [discovery()] });
  const queries = () => relay.requests("get_operation_result");
  await vi.waitFor(() => expect(queries()).toHaveLength(1));
  const [query] = queries();
  expect(query.request).toMatchObject({ target_request_id: original.request.request_id });
  expect(query.request.channel_id).not.toBe(original.request.channel_id);
  expect(app.get().launcher.busy).toBe(false);
  await expect(app.get().launcher.start(DEVICE, PROJECT)).resolves.toBeNull();
  relay.reply(query, { type: "get_operation_result_result", status: "error", error: { code: "not_found" } });
  await app.get().reader.refresh(DEVICE);
  await app.update({ discovered: [discovery()] });
  expect(queries()).toHaveLength(1);
  expect(pending()).toEqual([saved]);
  expect(app.onError).not.toHaveBeenCalled();

  const duplicate = app.get().launcher.start(DEVICE, PROJECT);
  relay.reply(queries()[1], { type: "get_operation_result_result", status: "error", error: { code: "unauthorized" } });
  await expect(duplicate).resolves.toBeNull();
  expect(app.onError).toHaveBeenLastCalledWith("unauthorized");
  expect(pending()).toEqual([saved]);

  relay.setState("closed");
  relay.setState("open");
  await vi.waitFor(() => expect(queries()).toHaveLength(3));
  const reconnectQuery = queries()[2];
  expect(reconnectQuery.request).toMatchObject({ target_request_id: saved.requestId });
  expect(reconnectQuery.request.channel_id).not.toBe(query.request.channel_id);
  relay.readSlots = [STOPPED];
  relay.reply(reconnectQuery, { type: "get_operation_result_result", status: "ok", result: { operation: "start_slot", slot: READY } });
  await vi.waitFor(() => {
    expect(pending()).toEqual([]);
    expect(app.get().reader.deviceReads.get(DEVICE)?.slots).toEqual([STOPPED]);
  });
  expect(relay.requests("start_slot")).toHaveLength(0);
  expect(app.onSettledFailure).not.toHaveBeenCalled();
  expect(window.sessionStorage.getItem(legacyKey)).toBe("legacy storage is not part of the owner ledger");
});

test.each(["automatic", "manual"] as const)("reports a settled start failure after timeout and %s reconciliation", async (mode) => {
  const app = await mount();
  const { relay } = app;
  vi.useFakeTimers();
  try {
    const onUnsettled = vi.fn();
    const start = app.get().launcher.start(DEVICE, PROJECT, onUnsettled);
    const [original] = relay.requests("start_slot");
    expect(relay.requests("get_operation_result")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(SLOT_LAUNCH_TIMEOUT_MS - 1);
    expect(relay.requests("get_operation_result")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(start).resolves.toBeNull();
    const [query] = relay.requests("get_operation_result");
    const originalId = original.request.request_id;
    expect(onUnsettled.mock.calls).toEqual([[originalId]]);
    expect(query.request).toMatchObject({ target_request_id: originalId });
    if (mode === "manual") {
      relay.reply(query, { type: "get_operation_result_result", status: "error", error: { code: "not_found" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(app.onSettledFailure).not.toHaveBeenCalled();
      expect(pending()).toEqual([expect.objectContaining({ requestId: originalId })]);
      const check = app.get().launcher.checkStart(DEVICE, originalId);
      const manual = relay.requests("get_operation_result")[1];
      expect(manual.request).toMatchObject({ target_request_id: originalId });
      relay.reply(manual, { type: "get_operation_result_result", status: "error", error: { code: "missing_credentials" } });
      await check;
    } else relay.reply(query, { type: "get_operation_result_result", status: "error", error: { code: "runtime_error" } });
    await vi.advanceTimersByTimeAsync(DEFAULT_CONTROL_TIMEOUT_MS);
    expect(relay.requests("start_slot")).toHaveLength(1);
    expect(relay.requests("get_operation_result")).toHaveLength(mode === "manual" ? 2 : 1);
    expect(pending()).toEqual([]);
    expect(relay.requests("list_slots")).toHaveLength(2);
    expect(app.onSettledFailure.mock.calls).toEqual([[DEVICE, originalId, mode === "manual" ? "missing_credentials" : "runtime_error"]]);
    expect(app.onSettledFailure).toHaveReturnedWith([]);
    expect(app.onError).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

test.each(["start_slot", "resume_slot"] as const)("%s only queries its original request while starting or stopping", async (operation) => {
  const app = await mount();
  const { relay } = app;
  const launcher = app.get().launcher;
  const progress = vi.fn();
  const submit = () => operation === "start_slot" ? launcher.start(DEVICE, PROJECT, progress) : launcher.resume(DEVICE, STOPPED, progress);
  const original = submit();
  const [direct] = relay.requests(operation);
  const id = direct.request.request_id;
  const starting = { ...READY, state: "starting" } as const;
  relay.reply(direct, operation === "start_slot"
    ? { type: "start_slot_result", status: "ok", result: { operation, slot: starting } }
    : { type: "resume_slot_result", status: "ok", result: { operation, slot: starting } });
  await expect(original).resolves.toBeNull();
  const [automatic] = relay.requests("get_operation_result");
  expect(automatic.request).toMatchObject({ target_request_id: id });
  relay.reply(automatic, { type: "get_operation_result_result", status: "ok", result: { operation, slot: { ...READY, state: "stopping" } } });
  // 显式重复发起仍只查账，不创建新请求。旧槽位 unknown 后才释放启动键。
  await new Promise(resolve => setTimeout(resolve, 0)); // 等一次异步回包处理完成，后台查账不占 busy。
  expect(pending()).toEqual([expect.objectContaining({ requestId: id })]);
  const repeated = submit();
  const queries = relay.requests("get_operation_result");
  expect(queries).toHaveLength(2);
  expect(queries[1].request).toMatchObject({ target_request_id: id });
  relay.reply(queries[1], { type: "get_operation_result_result", status: "ok", result: { operation, slot: { ...STOPPED, state: "unknown" } } });
  await expect(repeated).resolves.toBeNull();
  if (operation === "start_slot") expect(app.onSettledFailure).toHaveBeenCalledExactlyOnceWith(DEVICE, id, "slot_unknown");
  else expect(progress).toHaveBeenLastCalledWith(id, "settled", "slot_unknown");
  expect(relay.requests(operation)).toHaveLength(1);
  expect(pending()).toEqual([]);
  const next = submit();
  const [, second] = relay.requests(operation);
  expect(second.request.request_id).not.toBe(id);
  relay.reply(second, { type: `${operation}_result`, status: "error", error: { code: "shell_init_failed" } });
  await expect(next).resolves.toBeNull();
  if (operation === "start_slot") expect(progress).toHaveBeenLastCalledWith(null, "shell_init_failed");
  else expect(progress).toHaveBeenLastCalledWith(second.request.request_id, "settled", "shell_init_failed");
  expect(pending()).toEqual([]);
});

test("drops late direct results across discovery and Relay changes without clearing the ledger", async () => {
  const app = await mount();
  const { relay } = app;
  const getter = app.get().reader.getControlClient;
  const firstClient = getter(DEVICE);
  const starting = app.get().launcher.start(DEVICE, PROJECT);
  const [original] = relay.requests("start_slot");
  const success = { type: "start_slot_result", status: "ok", result: { operation: "start_slot", slot: READY } } as const;
  await app.update({ discovered: [discovery(DEVICE, REPLACEMENT_CONTROL)] });
  expect(app.get().reader.getControlClient).toBe(getter);
  expect(getter(DEVICE)).not.toBe(firstClient);
  relay.reply(original, success);
  await expect(starting).resolves.toBeNull();
  expect(pending()).toHaveLength(1);
  await vi.waitFor(() => expect(relay.requests("get_operation_result")).toHaveLength(1));
  const [query] = relay.requests("get_operation_result");
  expect(query.route.target).toEqual({ kind: "control", control_runtime_id: REPLACEMENT_CONTROL });
  expect(query.request).toMatchObject({ target_request_id: original.request.request_id });
  relay.reply(query, { type: "get_operation_result_result", status: "ok", result: { operation: "start_slot", slot: READY } });
  await vi.waitFor(() => expect(pending()).toHaveLength(0));

  const next = app.get().launcher.start(DEVICE, PROJECT);
  relay.reply(relay.requests("start_slot")[1], success);
  // 回包已被 ControlClient 接收，但 launcher 消费结果之前，控制连接已经失效。
  relay.setState("closed");
  expect(getter(DEVICE)).toBeNull();
  relay.setState("open");
  await expect(next).resolves.toBeNull();
  expect(pending()).toHaveLength(1);
  await vi.waitFor(() => expect(relay.requests("get_operation_result")).toHaveLength(2));
  expect(relay.requests("start_slot")).toHaveLength(2);
});

test("checks resume identity, gates unsafe state, and settles a known journal failure", async () => {
  const app = await mount();
  const { relay } = app;
  const launcher = app.get().launcher;
  await expect(launcher.resume(DEVICE, { ...STOPPED, state: "unknown" })).resolves.toBeNull();
  await expect(launcher.resume(DEVICE, { ...STOPPED, workspace: { kind: "worktree", name: "checked", available: false } })).resolves.toBeNull();
  await expect(launcher.resume(DEVICE, READY)).resolves.toBeNull();
  expect(relay.requests("resume_slot")).toHaveLength(0);

  // 停止态中的历史运行代不参与恢复；仍按槽位和会话核对。
  const resuming = launcher.resume(DEVICE, { ...STOPPED, runtime_instance_id: WORKER });
  const [first] = relay.requests("resume_slot");
  expect(first.request).toMatchObject({ slot_id: SLOT, session_id: SESSION });
  await vi.waitFor(() => expect(app.get().launcher.busy).toBe(true));
  relay.reply(first, { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: { ...READY, session_id: OTHER_SESSION } } });
  await expect(resuming).resolves.toBeNull();
  expect(app.onError).toHaveBeenLastCalledWith("unknown");
  expect(pending()).toHaveLength(1);

  const querying = launcher.resume(DEVICE, STOPPED);
  const [query] = relay.requests("get_operation_result");
  expect(query.request).toMatchObject({ target_request_id: first.request.request_id });
  relay.reply(query, { type: "get_operation_result_result", status: "error", error: { code: "slot_unknown" } });
  await expect(querying).resolves.toBeNull();
  expect(app.onError).toHaveBeenLastCalledWith("slot_unknown");
  expect(app.onSettledFailure.mock.calls).toEqual([[DEVICE, first.request.request_id, "slot_unknown"]]);
  expect(app.onSettledFailure).toHaveReturnedWith([]);
  expect(pending()).toHaveLength(0);

  const retry = launcher.resume(DEVICE, STOPPED);
  relay.reply(relay.requests("resume_slot")[1], { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
  await expect(retry).resolves.toEqual(READY);
});

test("a Control v2 query settles a resumed slot even if its current session changed", async () => {
  const app = await mount();
  const { relay } = app;
  const launcher = app.get().launcher;
  const original = launcher.resume(DEVICE, STOPPED);
  const [resume] = relay.requests("resume_slot");
  relay.reply(resume, { type: "resume_slot_result", status: "error", error: { code: "unauthorized" } });
  await expect(original).resolves.toBeNull();
  const lookup = launcher.resume(DEVICE, STOPPED);
  const [query] = relay.requests("get_operation_result");
  relay.reply(query, { type: "get_operation_result_result", status: "ok", result: { operation: "resume_slot", slot: { ...READY, session_id: OTHER_SESSION } } });
  await expect(lookup).resolves.toBeNull();
  expect(relay.requests("resume_slot")).toHaveLength(1);
  expect(pending()).toHaveLength(0);
});

test("keeps mismatched project and unconfirmed rejection, settles a matched result with no usable runtime without handing it off", async () => {
  const app = await mount();
  const { relay } = app;
  // ControlClient 已在传输层忽略错投。直接注入错误结果，单独验证 launcher 的第二道门禁。
  const client = app.get().reader.getControlClient(DEVICE)!;
  const start = vi.spyOn(client, "startSlot").mockResolvedValueOnce({ operation: "start_slot", slot: { ...READY, project_id: OTHER_PROJECT } });
  await expect(app.get().launcher.start(DEVICE, PROJECT)).resolves.toBeNull();
  start.mockRestore();
  expect(app.onError).toHaveBeenLastCalledWith("unknown");

  const rejected = app.get().launcher.start(DEVICE, OTHER_PROJECT);
  relay.reply(relay.requests("start_slot")[0], { type: "start_slot_result", status: "error", error: { code: "unauthorized" } });
  await expect(rejected).resolves.toBeNull();
  expect(pending()).toHaveLength(2);
  expect(app.onError).toHaveBeenLastCalledWith("unauthorized");

  const settling = app.get().launcher.resume(DEVICE, STOPPED);
  relay.reply(relay.requests("resume_slot")[0], { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: { ...READY, runtime_instance_id: undefined } } });
  await expect(settling).resolves.toBeNull();
  expect(pending().map((entry) => entry.operation)).toEqual(["start_slot", "start_slot"]);
});

test.each(["owner", "pairing"] as const)("a result cannot cross %s changes", async (mode) => {
  const app = await mount();
  const originalRelay = app.relay;
  const start = app.get().launcher.start(DEVICE, PROJECT);
  const [original] = originalRelay.requests("start_slot");
  const [saved] = pending();
  expect(saved.requestId).toBe(original.request.request_id);
  if (mode === "owner") await app.update({ ownerId: SECOND_OWNER, relay: new ProbeRelay(SECOND_OWNER) });
  else await app.update({ devices: DEVICES.filter(({ deviceId }) => deviceId !== DEVICE) });
  originalRelay.reply(original, { type: "start_slot_result", status: "ok", result: { operation: "start_slot", slot: READY } });
  await expect(start).resolves.toBeNull();
  expect(pending()).toEqual([saved]);
  expect(originalRelay.requests("get_operation_result")).toHaveLength(0);
  await app.update({ ownerId: OWNER, relay: originalRelay, devices: DEVICES });
  await vi.waitFor(() => expect(originalRelay.requests("get_operation_result")).toHaveLength(1));
  expect(originalRelay.requests("get_operation_result")[0].request).toMatchObject({ target_request_id: saved.requestId });
});

test("reports a message resume synchronously, without global busy or a refresh error", async () => {
  const refresh = vi.fn().mockRejectedValue(new Error("refresh failed"));
  const app = await mount({}, refresh);
  const { relay } = app;
  const progress = vi.fn();
  const launcher = app.get().launcher;
  await expect(launcher.resume(DEVICE, READY, progress)).resolves.toBeNull();
  expect(progress).not.toHaveBeenCalled();

  const resuming = launcher.resume(DEVICE, STOPPED, progress);
  const [original] = relay.requests("resume_slot");
  const id = original.request.request_id;
  expect(progress.mock.calls).toEqual([[id, "pending"]]);
  expect(pending()).toEqual([expect.objectContaining({ requestId: id })]);
  await app.update({});
  expect(app.get().launcher.busy).toBe(false);
  await expect(launcher.checkResume(DEVICE, id)).resolves.toBeUndefined();
  const attached = vi.fn();
  const repeated = launcher.resume(DEVICE, STOPPED, attached);
  expect(attached).toHaveBeenCalledExactlyOnceWith(id, "pending");
  await expect(repeated).resolves.toBeNull();
  expect(relay.requests("resume_slot")).toHaveLength(1);
  expect(relay.requests("get_operation_result")).toHaveLength(0);

  relay.reply(original, { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
  await expect(resuming).resolves.toEqual(READY);
  expect(progress.mock.calls).toEqual([[id, "pending"], [id, "settled"]]);
  expect(attached.mock.calls).toEqual([[id, "pending"], [id, "settled"]]);
  expect(pending()).toEqual([]);
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledExactlyOnceWith(DEVICE));
  expect(app.onError).not.toHaveBeenCalled();
});

test.each(["slot_active", "stale", "not_found", "project_unavailable", "request_conflict", "unauthorized", "shutting_down", "capacity"] as const)(
  "settles a directly rejected message resume with %s",
  async (code) => {
    const app = await mount();
    const { relay } = app;
    const progress = vi.fn();
    const resuming = app.get().launcher.resume(DEVICE, STOPPED, progress);
    const [original] = relay.requests("resume_slot");
    const id = original.request.request_id;
    relay.reply(original, { type: "resume_slot_result", status: "error", error: { code } });
    await expect(resuming).resolves.toBeNull();
    expect(progress.mock.calls).toEqual([[id, "pending"], [id, "settled", code]]);
    expect(pending()).toEqual([]);
    await app.get().launcher.checkResume(DEVICE, id);
    expect(relay.requests("get_operation_result")).toHaveLength(0);
    expect(app.onError).not.toHaveBeenCalled();
  },
);

test.each(["automatic", "manual"] as const)("notifies a message resume after timeout and %s reconciliation without returning a slot", async (mode) => {
  const app = await mount({ discovered: [discovery(), discovery(SECOND_DEVICE)] });
  const { relay } = app;
  const queries = () => relay.requests("get_operation_result");
  vi.useFakeTimers();
  try {
    const progress = vi.fn();
    const launcher = app.get().launcher;
    const resuming = launcher.resume(DEVICE, STOPPED, progress);
    const [original] = relay.requests("resume_slot");
    const id = original.request.request_id;
    await vi.advanceTimersByTimeAsync(SLOT_LAUNCH_TIMEOUT_MS);
    await expect(resuming).resolves.toBeNull();
    expect(progress.mock.calls).toEqual([[id, "pending"], [id, "unknown"]]);
    expect(queries()[0].request).toMatchObject({ target_request_id: id });
    if (mode === "manual") {
      relay.reply(queries()[0], { type: "get_operation_result_result", status: "error", error: { code: "not_found" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(progress).toHaveBeenCalledTimes(2);
      expect(pending()).toEqual([expect.objectContaining({ requestId: id })]);
      await launcher.checkResume(SECOND_DEVICE, id);
      await launcher.checkStart(DEVICE, id);
      expect(queries()).toHaveLength(1);

      const check = launcher.checkResume(DEVICE, id);
      expect(queries()[1].request).toMatchObject({ target_request_id: id });
      relay.reply(queries()[1], { type: "get_operation_result_result", status: "error", error: { code: "slot_active" } });
      await expect(check).resolves.toBeUndefined();
      expect(progress).toHaveBeenCalledTimes(2);
      expect(pending()).toHaveLength(1);

      const failure = launcher.checkResume(DEVICE, id);
      expect(queries()[2].request).toMatchObject({ target_request_id: id });
      relay.reply(queries()[2], { type: "get_operation_result_result", status: "error", error: { code: "slot_unknown" } });
      await expect(failure).resolves.toBeUndefined();
      expect(progress).toHaveBeenLastCalledWith(id, "settled", "slot_unknown");
    } else {
      relay.reply(queries()[0], { type: "get_operation_result_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
      await vi.advanceTimersByTimeAsync(0);
      expect(progress).toHaveBeenLastCalledWith(id, "settled");
    }
    expect(progress).toHaveBeenCalledTimes(3);
    expect(relay.requests("resume_slot")).toHaveLength(1);
    expect(pending()).toEqual([]);
    expect(app.onError).not.toHaveBeenCalled();
    expect(app.onSettledFailure).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

test("attaches a message to an existing ledger entry without retrying or handing off a queried slot", async () => {
  const app = await mount();
  const { relay } = app;
  const launcher = app.get().launcher;
  const original = launcher.resume(DEVICE, STOPPED);
  const [direct] = relay.requests("resume_slot");
  const id = direct.request.request_id;
  relay.reply(direct, { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: { ...READY, project_id: OTHER_PROJECT } } });
  await expect(original).resolves.toBeNull();
  expect(app.onError).toHaveBeenCalledExactlyOnceWith("unknown");
  const progress = vi.fn();
  const lookup = launcher.resume(DEVICE, STOPPED, progress);
  const [query] = relay.requests("get_operation_result");
  expect(progress).toHaveBeenCalledExactlyOnceWith(id, "pending");
  expect(query.request).toMatchObject({ target_request_id: id });
  relay.reply(query, { type: "get_operation_result_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
  await expect(lookup).resolves.toBeNull();
  expect(progress.mock.calls).toEqual([[id, "pending"], [id, "settled"]]);
  expect(relay.requests("resume_slot")).toHaveLength(1);
  expect(pending()).toEqual([]);
  expect(app.onError).toHaveBeenCalledTimes(1);
});

test("a disconnected message resume becomes unknown then settles on the replacement channel", async () => {
  const app = await mount();
  const { relay } = app;
  const progress = vi.fn();
  const resuming = app.get().launcher.resume(DEVICE, STOPPED, progress);
  const [original] = relay.requests("resume_slot");
  const id = original.request.request_id;
  relay.setState("closed");
  await expect(resuming).resolves.toBeNull();
  expect(progress.mock.calls).toEqual([[id, "pending"], [id, "unknown"]]);
  relay.setState("open");
  const queries = () => relay.requests("get_operation_result");
  await vi.waitFor(() => expect(queries()).toHaveLength(1));
  const [query] = queries();
  expect(query.request).toMatchObject({ target_request_id: id });
  expect(query.request.channel_id).not.toBe(original.request.channel_id);
  relay.reply(original, { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
  expect(progress).toHaveBeenCalledTimes(2);
  relay.reply(query, { type: "get_operation_result_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
  await vi.waitFor(() => expect(progress.mock.calls).toEqual([[id, "pending"], [id, "unknown"], [id, "settled"]]));
  expect(app.onError).not.toHaveBeenCalled();
});

test.each(["owner", "pairing"] as const)("drops message resume listeners across %s changes", async (mode) => {
  const app = await mount();
  const { relay } = app;
  const progress = vi.fn();
  const resuming = app.get().launcher.resume(DEVICE, STOPPED, progress);
  const [original] = relay.requests("resume_slot");
  const id = original.request.request_id;
  if (mode === "owner") await app.update({ ownerId: SECOND_OWNER, relay: new ProbeRelay(SECOND_OWNER) });
  else await app.update({ devices: DEVICES.filter(({ deviceId }) => deviceId !== DEVICE) });
  relay.reply(original, { type: "resume_slot_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
  await expect(resuming).resolves.toBeNull();
  expect(progress).toHaveBeenCalledExactlyOnceWith(id, "pending");
  await app.update({ ownerId: OWNER, relay, devices: DEVICES });
  const queries = () => relay.requests("get_operation_result");
  await vi.waitFor(() => expect(queries()).toHaveLength(1));
  expect(queries()[0].request).toMatchObject({ target_request_id: id });
  relay.reply(queries()[0], { type: "get_operation_result_result", status: "ok", result: { operation: "resume_slot", slot: READY } });
  await vi.waitFor(() => expect(pending()).toEqual([]));
  expect(progress).toHaveBeenCalledExactlyOnceWith(id, "pending");
});
