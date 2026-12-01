import { useEffect } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import {
  decodeControlRequest,
  encodeControlResponse,
  type ControlRequest,
  type ControlResponse,
  type SlotSummary,
} from "@pi-deck/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-deck/protocol/outer";
import type { RelayClient } from "@/lib/pi-deck/relay-client";
import { openPwaDatabase } from "@/lib/pwa/db";
import { renderPwa } from "@/test/browser/render";
import { useDeviceConsole } from "./use-device-console";

const STORAGE_KEY = "pi-deck-control-operations";
const DEVICE = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
const OWNER = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const CONTROL = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const SLOT = "55555555-5555-4555-8555-555555555555";
const SESSION = "66666666-6666-4666-8666-666666666666";
const RUNTIME = "77777777-7777-4777-8777-777777777777";
const project = { project_id: PROJECT, name: "Demo" };

function slot(state: SlotSummary["state"]): SlotSummary {
  return { slot_id: SLOT, project_id: PROJECT, session_id: SESSION, state, ...(["starting", "ready", "running", "stopping"].includes(state) ? { runtime_instance_id: RUNTIME } : {}) };
}

type Listener = (value: unknown) => void;
type Handler = (request: ControlRequest, relay: FakeRelay, route: OwnerRoute) => void;

class FakeRelay {
  readonly ownerId = OWNER;
  state = "open";
  readonly requests: ControlRequest[] = [];
  readonly routes: OwnerRoute[] = [];
  handler: Handler = () => undefined;
  private readonly listeners = new Map<string, Set<Listener>>();

  on(event: string, listener: Listener): () => void {
    const listeners = this.listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return () => { listeners.delete(listener); };
  }

  sendRoute(route: OwnerRoute): boolean {
    const request = decodeControlRequest(route.ct);
    this.requests.push(request);
    this.routes.push(route);
    queueMicrotask(() => this.handler(request, this, route));
    return true;
  }

  respond(route: OwnerRoute, request: ControlRequest, response: ControlResponse): void {
    const reply: RouteToOwner = {
      ...route,
      target_owner_id: OWNER,
      delivery_id: `delivery_${crypto.randomUUID()}`,
      ct: encodeControlResponse(response),
    };
    for (const listener of this.listeners.get("route") ?? []) listener(reply);
  }

  /** 模拟回包丢失后的连接失效：只释放等待，不重发业务请求。 */
  failPending(): void {
    this.state = "closed";
    for (const listener of this.listeners.get("state") ?? []) listener("closed");
    this.state = "open";
  }
}

function okHead(request: ControlRequest) {
  return {
    control_version: 1 as const,
    in_reply_to: request.request_id,
    target_channel_id: request.channel_id,
    status: "ok" as const,
  };
}

function errorHead(request: ControlRequest) {
  return {
    control_version: 1 as const,
    in_reply_to: request.request_id,
    target_channel_id: request.channel_id,
    status: "error" as const,
  };
}

function baseHandler(slots: () => SlotSummary[]): Handler {
  return (request, relay, route) => {
    const head = okHead(request);
    if (request.type === "list_projects") {
      relay.respond(route, request, { ...head, type: "list_projects_result", result: { items: [project] } });
      return;
    }
    if (request.type === "list_slots") {
      relay.respond(route, request, { ...head, type: "list_slots_result", result: { items: slots() } });
      return;
    }
    if (request.type === "start_slot") {
      relay.respond(route, request, { ...head, type: "start_slot_result", result: { operation: "start_slot", slot: slot("ready") } });
      return;
    }
    if (request.type === "resume_slot") {
      relay.respond(route, request, { ...head, type: "resume_slot_result", result: { operation: "resume_slot", slot: slot("ready") } });
      return;
    }
    if (request.type === "get_operation_result") {
      relay.respond(route, request, { ...head, type: "get_operation_result_result", result: { operation: "start_slot", slot: slot("running") } });
      return;
    }
    relay.respond(route, request, { ...head, type: "stop_slot_result", result: slot("stopped") });
  };
}

type ConsoleController = ReturnType<typeof useDeviceConsole>;

function Harness({ relay, expose }: { relay: RelayClient; expose: (value: ConsoleController) => void }) {
  const controller = useDeviceConsole({ relay, deviceId: DEVICE, controlRuntimeId: CONTROL });
  useEffect(() => { expose(controller); });
  return <>
    <output data-testid="error">{controller.error ?? ""}</output>
    <output data-testid="pending">{controller.pending.map((entry) => entry.requestId).join(",")}</output>
    <output data-testid="slots">{controller.slots.map((item) => item.state).join(",")}</output>
  </>;
}

async function mount(relay: FakeRelay) {
  const ref: { current: ConsoleController | null } = { current: null };
  const screen = await renderPwa(<Harness relay={relay as unknown as RelayClient} expose={(value) => { ref.current = value; }} />);
  await vi.waitFor(() => {
    expect(ref.current?.projects).toHaveLength(1);
    expect(ref.current?.loading).toBe(false);
  });
  return { screen, current: () => ref.current! };
}

beforeEach(async () => {
  window.sessionStorage.clear();
  const db = await openPwaDatabase();
  await Promise.all(db.tables.map((table) => table.clear()));
});

test("same-tick double start sends one mutation, settles on ready, and uses a new id next time", async () => {
  let dropStart = true;
  const base = baseHandler(() => []);
  const relay = new FakeRelay();
  relay.handler = (request, instance, route) => {
    if (request.type === "start_slot" && dropStart) return;
    base(request, instance, route);
  };
  const { screen, current } = await mount(relay);
  try {
    current().start(PROJECT);
    current().start(PROJECT);
    await vi.waitFor(() => expect(current().pending).toHaveLength(1));
    const starts = relay.requests.filter((request) => request.type === "start_slot");
    expect(starts).toHaveLength(1);
    expect(relay.requests.some((request) => request.type === "get_operation_result")).toBe(false);

    const first = starts[0];
    if (first.type !== "start_slot") throw new Error("missing start request");
    const index = relay.requests.indexOf(first);
    relay.respond(relay.routes[index], first, {
      ...okHead(first),
      type: "start_slot_result",
      result: { operation: "start_slot", slot: slot("ready") },
    });
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));

    dropStart = false;
    current().start(PROJECT);
    await vi.waitFor(() => expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(2));
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));
    const second = relay.requests.filter((request) => request.type === "start_slot")[1];
    if (second.type !== "start_slot") throw new Error("missing second start request");
    expect(second.request_id).not.toBe(first.request_id);
  } finally { await screen.unmount(); }
});

test("a start with no reply keeps its id and a repeat start only queries the same operation", async () => {
  const base = baseHandler(() => []);
  const relay = new FakeRelay();
  relay.handler = (request, instance, route) => {
    if (request.type === "start_slot") return;
    if (request.type === "get_operation_result") {
      instance.respond(route, request, {
        ...errorHead(request),
        type: "get_operation_result_result",
        error: { code: "not_found" },
      });
      return;
    }
    base(request, instance, route);
  };
  const { screen, current } = await mount(relay);
  try {
    current().start(PROJECT);
    await vi.waitFor(() => expect(current().pending).toHaveLength(1));
    const first = relay.requests.find((request) => request.type === "start_slot");
    if (first?.type !== "start_slot") throw new Error("missing start request");

    relay.failPending();
    await vi.waitFor(() => expect(current().loading).toBe(false));

    current().start(PROJECT);
    await vi.waitFor(() => expect(relay.requests.filter((request) => request.type === "get_operation_result")).toHaveLength(1));
    const query = relay.requests.find((request) => request.type === "get_operation_result");
    if (query?.type !== "get_operation_result") throw new Error("missing query request");
    expect(query.target_request_id).toBe(first.request_id);
    expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(1);

    await vi.waitFor(() => expect(current().error).toBe("not_found"));
    expect(current().pending).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("a successful query settles the ledger without applying its old slot snapshot", async () => {
  let slots: SlotSummary[] = [];
  const base = baseHandler(() => slots);
  const relay = new FakeRelay();
  relay.handler = (request, instance, route) => {
    if (request.type === "start_slot") return;
    base(request, instance, route);
  };
  const { screen, current } = await mount(relay);
  try {
    current().start(PROJECT);
    await vi.waitFor(() => expect(current().pending).toHaveLength(1));
    const first = relay.requests.find((request) => request.type === "start_slot");
    if (first?.type !== "start_slot") throw new Error("missing start request");

    relay.failPending();
    await vi.waitFor(() => expect(current().loading).toBe(false));
    slots = [slot("stopped")];

    current().start(PROJECT);
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));
    await vi.waitFor(() => expect(current().slots).toEqual([expect.objectContaining({ state: "stopped" })]));
    expect(relay.requests.filter((request) => request.type === "get_operation_result")).toHaveLength(1);
    expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(1);
    await expect.element(screen.getByTestId("slots")).toHaveTextContent("stopped");
  } finally { await screen.unmount(); }
});

test("resume settles on ready and a crashed snapshot allows a new resume id", async () => {
  let slots: SlotSummary[] = [slot("stopped")];
  const relay = new FakeRelay();
  relay.handler = baseHandler(() => slots);
  const { screen, current } = await mount(relay);
  try {
    await vi.waitFor(() => expect(current().slots[0]?.state).toBe("stopped"));
    current().resume(current().slots[0]);
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));
    await vi.waitFor(() => expect(relay.requests.filter((request) => request.type === "resume_slot")).toHaveLength(1));

    slots = [slot("crashed")];
    current().refresh();
    await vi.waitFor(() => expect(current().slots[0]?.state).toBe("crashed"));
    current().resume(current().slots[0]);
    await vi.waitFor(() => expect(relay.requests.filter((request) => request.type === "resume_slot")).toHaveLength(2));
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));

    const resumes = relay.requests.filter((request) => request.type === "resume_slot");
    const [first, second] = resumes;
    if (first.type !== "resume_slot" || second.type !== "resume_slot") throw new Error("missing resume requests");
    expect(second.request_id).not.toBe(first.request_id);
  } finally { await screen.unmount(); }
});

test.each(["starting", "running", "unknown"] as const)("confirmed operation in %s state settles independently of slot lifecycle", async (state) => {
  const relay = new FakeRelay(); const base = baseHandler(() => []);
  relay.handler = (request, instance, route) => {
    if (request.type === "start_slot") { instance.respond(route, request, { ...okHead(request), type: "start_slot_result", result: { operation: "start_slot", slot: slot(state) } }); return; }
    base(request, instance, route);
  };
  const { screen, current } = await mount(relay);
  try {
    current().start(PROJECT);
    await vi.waitFor(() => expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(1));
    await vi.waitFor(() => expect(current().slots[0]?.state).toBe(state));
    await vi.waitFor(() => expect(current().loading).toBe(false));
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));
    current().start(PROJECT);
    await vi.waitFor(() => expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(2));
    const requests = relay.requests.filter((request) => request.type === "start_slot");
    expect(requests[0].request_id).not.toBe(requests[1].request_id);
  } finally { await screen.unmount(); }
});

test.each(["direct", "query"] as const)("confirmed business failure via %s releases the intent without automatic retry", async (mode) => {
  const relay = new FakeRelay(); const base = baseHandler(() => [slot("failed")]);
  relay.handler = (request, instance, route) => {
    if (request.type === "start_slot") {
      if (mode === "direct") instance.respond(route, request, { ...errorHead(request), type: "start_slot_result", error: { code: "missing_credentials" } });
      return;
    }
    if (request.type === "get_operation_result") { instance.respond(route, request, { ...errorHead(request), type: "get_operation_result_result", error: { code: "runtime_error" } }); return; }
    base(request, instance, route);
  };
  const { screen, current } = await mount(relay);
  try {
    current().start(PROJECT);
    await vi.waitFor(() => expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(1));
    if (mode === "query") {
      await vi.waitFor(() => expect(current().pending).toHaveLength(1));
      relay.failPending(); await vi.waitFor(() => expect(current().loading).toBe(false));
      current().start(PROJECT);
    }
    await vi.waitFor(() => expect(current().error).toBe(mode === "direct" ? "missing_credentials" : "runtime_error"));
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));
    expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(1);
    relay.handler = base;
    current().start(PROJECT);
    await vi.waitFor(() => expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(2));
  } finally { await screen.unmount(); }
});

test("a queried slot_unknown settles the intent and refreshes slots without replay", async () => {
  let slots: SlotSummary[] = [];
  let listSlots = 0;
  const base = baseHandler(() => { listSlots += 1; return slots; });
  const relay = new FakeRelay();
  relay.handler = (request, instance, route) => {
    if (request.type === "start_slot") return;
    if (request.type === "get_operation_result") {
      slots = [slot("unknown")];
      instance.respond(route, request, { ...errorHead(request), type: "get_operation_result_result", error: { code: "slot_unknown" } });
      return;
    }
    base(request, instance, route);
  };
  const { screen, current } = await mount(relay);
  try {
    current().start(PROJECT);
    await vi.waitFor(() => expect(current().pending).toHaveLength(1));
    const first = relay.requests.find((request) => request.type === "start_slot");
    if (first?.type !== "start_slot") throw new Error("missing start request");
    relay.failPending();
    await vi.waitFor(() => expect(current().loading).toBe(false));

    const before = listSlots;
    current().query(first.request_id);
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));
    await vi.waitFor(() => expect(current().error).toBe("slot_unknown"));
    await vi.waitFor(() => expect(current().slots[0]?.state).toBe("unknown"));
    expect(listSlots).toBe(before + 1);
    expect(relay.requests.filter((request) => request.type === "get_operation_result")).toHaveLength(1);
    expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("a settlement waits for the in-flight initial slot list and then reloads the latest slots", async () => {
  // 第一期：留下一条结果未知的启动意图，模拟重连后需要自动查询。
  const firstRelay = new FakeRelay();
  firstRelay.handler = (request, instance, route) => {
    if (request.type === "start_slot") return;
    baseHandler(() => [])(request, instance, route);
  };
  const first = await mount(firstRelay);
  try {
    first.current().start(PROJECT);
    await vi.waitFor(() => expect(first.current().pending).toHaveLength(1));
  } finally { await first.screen.unmount(); }
  await vi.waitFor(() => expect(window.sessionStorage.getItem(STORAGE_KEY)).toContain("start_slot"));

  // 第二期：初始 list_slots 未完成时，自动恢复查询先返回 slot_unknown。
  const relay = new FakeRelay();
  let listSlots = 0;
  let held: { route: OwnerRoute; request: ControlRequest } | null = null;
  relay.handler = (request, instance, route) => {
    if (request.type === "list_projects") {
      instance.respond(route, request, { ...okHead(request), type: "list_projects_result", result: { items: [project] } });
      return;
    }
    if (request.type === "list_slots") {
      listSlots += 1;
      if (listSlots === 1) { held = { route, request }; return; }
      instance.respond(route, request, { ...okHead(request), type: "list_slots_result", result: { items: [slot("unknown")] } });
      return;
    }
    if (request.type === "get_operation_result") {
      instance.respond(route, request, { ...errorHead(request), type: "get_operation_result_result", error: { code: "slot_unknown" } });
    }
  };
  const ref: { current: ConsoleController | null } = { current: null };
  const screen = await renderPwa(<Harness relay={relay as unknown as RelayClient} expose={(value) => { ref.current = value; }} />);
  try {
    await vi.waitFor(() => expect(relay.requests.some((request) => request.type === "get_operation_result")).toBe(true));
    await vi.waitFor(() => expect(ref.current?.pending).toHaveLength(0));
    expect(listSlots).toBe(1);

    const response = held!;
    relay.respond(response.route, response.request, { ...okHead(response.request), type: "list_slots_result", result: { items: [slot("stopped")] } });
    await vi.waitFor(() => expect(listSlots).toBe(2));
    await vi.waitFor(() => expect(ref.current?.slots[0]?.state).toBe("unknown"));
    expect(ref.current?.error).toBe("slot_unknown");
    expect(relay.requests.filter((request) => request.type === "get_operation_result")).toHaveLength(1);
    expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test("typed direct failures settle, refresh slots and never replay or expose raw details", async () => {
  let slots: SlotSummary[] = [];
  let listSlots = 0;
  const base = baseHandler(() => { listSlots += 1; return slots; });
  const relay = new FakeRelay();
  relay.handler = (request, instance, route) => {
    if (request.type === "start_slot") {
      slots = [slot("running")];
      instance.respond(route, request, { ...errorHead(request), type: "start_slot_result", error: { code: "slot_active" } });
      return;
    }
    if (request.type === "stop_slot") {
      instance.respond(route, request, { ...errorHead(request), type: "stop_slot_result", error: { code: "slot_unknown" } });
      return;
    }
    base(request, instance, route);
  };
  const { screen, current } = await mount(relay);
  try {
    const before = listSlots;
    current().start(PROJECT);
    await vi.waitFor(() => expect(current().error).toBe("slot_active"));
    await vi.waitFor(() => expect(current().pending).toHaveLength(0));
    await vi.waitFor(() => expect(current().slots[0]?.state).toBe("running"));
    expect(listSlots).toBe(before + 1);
    expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(1);

    const beforeStop = listSlots;
    current().stop(current().slots[0]);
    await vi.waitFor(() => expect(current().error).toBe("slot_unknown"));
    await vi.waitFor(() => expect(listSlots).toBe(beforeStop + 1));
    expect(current().slots[0]?.state).toBe("running");
    expect(relay.requests.filter((request) => request.type === "stop_slot")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("a transport failure keeps the intent and reports a controlled status, not the raw message", async () => {
  const relay = new FakeRelay();
  relay.handler = (request, instance, route) => {
    if (request.type === "start_slot") return;
    baseHandler(() => [])(request, instance, route);
  };
  const { screen, current } = await mount(relay);
  try {
    current().start(PROJECT);
    await vi.waitFor(() => expect(current().pending).toHaveLength(1));
    relay.failPending();
    await vi.waitFor(() => expect(current().error).toBe("transport"));
    expect(current().error).not.toContain("stale");
    expect(current().pending).toHaveLength(1);
    expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("a corrupt ledger is reported as a controlled local failure and blocks start without sending", async () => {
  window.sessionStorage.setItem(STORAGE_KEY, "{not json");
  const relay = new FakeRelay();
  relay.handler = baseHandler(() => []);
  const { screen, current } = await mount(relay);
  try {
    await vi.waitFor(() => expect(current().error).toBe("local"));
    current().start(PROJECT);
    await vi.waitFor(() => expect(current().error).toBe("local"));
    expect(relay.requests.filter((request) => request.type === "start_slot")).toHaveLength(0);
    expect(current().pending).toHaveLength(0);
    await expect.element(screen.getByTestId("error")).toHaveTextContent("local");
    expect(current().error).not.toContain("operation ledger");
  } finally { await screen.unmount(); }
});
