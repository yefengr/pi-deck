import type { ProviderBinding } from "@pi-deck/protocol/control";
import type { ClientFrame, ServerFrame, SessionStatus, ThinkingLevel, WireModel } from "@pi-deck/protocol/session";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { LaunchConfigReply } from "./launch-configuration";
import { OnlineConfiguration } from "./online-configuration";
import { OPERATION_CONFIRMATION_TIMEOUT_MS as timeout } from "./operation-feedback";
import type { TimelineScope } from "./timeline-runtime";

const scope: TimelineScope = { deviceId: "device", endpointId: "slot", runtimeInstanceId: "runtime",
  sessionId: "session", selfSenderRef: "owner", channelId: "channel", leafId: "leaf" };
const model = (id: string, provider = "fixture"): WireModel => ({ provider, id, name: "Same display name",
  context_window: 4096, reasoning: true, vision: false });
const [a, b, c] = [model("a"), model("b"), model("c")];
const d = model(b.id, "another-provider");
const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const catalog: LaunchConfigReply["models"] = [a, b, c, d].map(item => ({ ...item,
  available_thinking_levels: item === b ? ["low", "high"] : levels }));
const pm = model("a", "pm");
const oldGroup: ProviderBinding = { groupId: "old", channel: "old-line", stale: false };
const nextGroup: ProviderBinding = { groupId: "new", channel: "new-line", stale: false };
const selection = { groupId: nextGroup.groupId!, revision: "catalog-revision" };
const reply = (request: ClientFrame) => ({ protocol_version: 2 as const, target_channel_id: scope.channelId, in_reply_to: request.id });
function list(request: ClientFrame, current: WireModel | undefined, thinking: ThinkingLevel, binding?: ProviderBinding): LaunchConfigReply {
  return { ...reply(request), type: "models_list", models: catalog, truncated: false, current, thinking_level: thinking,
    available_thinking_levels: levels, provider_binding: binding };
}
function status(model: WireModel, thinking: ThinkingLevel, output = 0, binding?: ProviderBinding): SessionStatus {
  return { model, thinking_level: thinking, provider_binding: binding, branch: null, context: null, extensions: [],
    usage: { input: 0, output, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null } };
}

const instances: OnlineConfiguration[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  for (const instance of instances.splice(0)) instance.close();
  vi.useRealTimers();
});

function setup(initial: WireModel | null = a, thinking: ThinkingLevel = "medium", binding?: ProviderBinding) {
  const frames: ClientFrame[] = [];
  const settled = vi.fn<(verified: boolean) => void>();
  const confirmed = vi.fn();
  const current = vi.fn<() => TimelineScope | null>(() => scope);
  const send = vi.fn((frame: ClientFrame) => { frames.push(frame); return true; });
  const config = new OnlineConfiguration({ current, send, changed: vi.fn(), confirmed, settled });
  instances.push(config);
  const messages = () => frames.map(frame => frame.type);
  const last = () => frames.at(-1)!;
  const read = (model: WireModel | undefined, level: ThinkingLevel, binding?: ProviderBinding, request = last()) =>
    config.receive(list(request, model, level, binding));
  const modelOk = (model: WireModel, level: ThinkingLevel, request = last(), provider_binding?: ProviderBinding) =>
    config.receive({ ...reply(request), type: "action_ok", action: "model_set", model, thinking_level: level,
      available_thinking_levels: levels, provider_binding });
  const thinkingOk = (level: ThinkingLevel, request = last()) =>
    config.receive({ ...reply(request), type: "action_ok", action: "thinking_set", thinking_level: level });
  const fail = (action: "model_set" | "thinking_set" | "provider_select", request = last()) =>
    config.receive({ ...reply(request), type: "action_error", action, error: "operation failed" });
  if (initial) {
    config.refresh();
    expect(read(initial, thinking, binding)).toBe(true);
    frames.length = 0;
    settled.mockClear();
    confirmed.mockClear();
  }
  return { config, frames, messages, last, current, send, settled, confirmed, read, modelOk, thinkingOk, fail };
}

describe("online configuration", () => {
  test("serializes A → B → C, keeps the newest preview and writes only C's explicit level", () => {
    const h = setup();
    expect(h.config.select(b)).toBe(true);
    expect(h.config.view.preview).toMatchObject({ model: b, thinking: "high", levels: ["low", "high"] });
    expect(h.config.actual?.model).toEqual(a);
    expect(h.confirmed).not.toHaveBeenCalled();
    h.config.select(b, "low");
    h.config.select(c);
    expect(h.config.view.preview).toMatchObject({ model: c, thinking: "medium" });
    h.config.select(c, "high");
    h.config.select(c, "high");
    expect(h.messages()).toEqual(["model_set"]);
    expect(h.last()).toMatchObject({ provider: b.provider, model_id: b.id });
    h.modelOk(b, "low");
    expect(h.config.actual?.thinking).toBe("low");
    expect(h.config.view.preview).toMatchObject({ model: c, thinking: "high" });
    expect(h.last()).toMatchObject({ type: "model_set", provider: c.provider, model_id: c.id });
    h.modelOk(c, "low");
    expect(h.last()).toMatchObject({ type: "thinking_set", provider: c.provider, model_id: c.id, level: "high" });
    expect(h.settled).not.toHaveBeenCalled();
    h.thinkingOk("medium");
    expect(h.messages()).toEqual(["model_set", "model_set", "thinking_set"]);
    expect(h.config.actual).toMatchObject({ model: c, thinking: "medium" });
    expect(h.config.view).toMatchObject({ changing: false, preview: undefined });
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(true);
  });

  test.each([
    { available: ["minimal"], from: "high", expected: "minimal" },
    { available: levels, from: "max", expected: "max" },
    { available: ["off", "high"], from: "low", expected: "high" },
    { available: [], from: "high", expected: null },
  ] satisfies { available: ThinkingLevel[]; from: ThinkingLevel; expected: ThinkingLevel | null }[])(
    "previews $available from the latest confirmed $from without writing the preview", ({ available, from, expected }) => {
      const h = setup(null);
      h.config.refresh();
      h.config.receive({ ...list(h.last(), a, "medium"), models: [{ ...b, available_thinking_levels: available }] });
      h.config.select(a, from);
      h.thinkingOk(from);
      h.config.select(b);
      expect(h.config.view.preview).toMatchObject({ model: b, levels: available, thinking: expected });
      expect(h.config.actual).toMatchObject({ model: a, thinking: from });
      h.modelOk(b, expected ?? "off");
      expect(h.messages()).toEqual(["list_models", "thinking_set", "model_set"]);
    });

  test("does not guess the preview without an actual level", () => {
    const h = setup(null);
    h.config.refresh();
    h.read(undefined, "off");
    h.config.select(b);
    expect(h.config.view.preview).toMatchObject({ model: b, levels: ["low", "high"], thinking: null });
    expect(h.config.actual).toBeUndefined();
    expect(h.messages()).toEqual(["list_models", "model_set"]);
  });

  test("a timed-out B write is read back once before C; C failing uses B, not A", () => {
    const h = setup();
    h.config.refresh();
    const obsoleteList = h.last();
    h.config.select(b);
    const bWrite = h.last();
    h.config.select(c);
    vi.advanceTimersByTime(timeout);
    const bRead = h.last();
    expect(h.messages()).toEqual(["list_models", "model_set", "list_models"]);
    expect(bRead).toMatchObject({ channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId });
    expect(h.read(a, "medium", undefined, obsoleteList)).toBe(false);
    expect(h.modelOk(b, "high", bWrite)).toBe(false);
    expect(h.config.receive({ ...list(bRead, b, "low"), target_channel_id: "other-channel" })).toBe(false);
    expect(h.settled).not.toHaveBeenCalled();
    expect(h.read(b, "low", undefined, bRead)).toBe(true);
    expect(h.last()).toMatchObject({ type: "model_set", model_id: c.id });
    h.fail("model_set");
    expect(h.config.takeNotice()).toBeUndefined();
    h.read(b, "low");
    expect(h.config.takeNotice()).toMatchObject({ kind: "unchanged", actual: { model: b, thinking: "low" } });
    expect(h.messages()).toEqual(["list_models", "model_set", "list_models", "model_set", "list_models"]);
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(true);
  });

  test("a dropped B reply followed by readback B only writes the remaining necessary B level", () => {
    const h = setup();
    h.config.select(b);
    const write = h.last();
    h.config.select(b, "high");
    vi.advanceTimersByTime(timeout);
    h.read(b, "low");
    expect(h.last()).toMatchObject({ type: "thinking_set", provider: b.provider, model_id: b.id, level: "high" });
    expect(h.modelOk(b, "low", write)).toBe(false);
    h.thinkingOk("high");
    expect(h.messages()).toEqual(["model_set", "list_models", "thinking_set"]);
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(true);
  });

  test.each([{ actual: a, notice: "unchanged" }, { actual: b, notice: undefined }, { actual: d, notice: "changed" }])(
    "resolves an ambiguous B write only from actual $actual.provider/$actual.id, never from a push", ({ actual, notice }) => {
      const h = setup();
      h.config.select(b);
      h.config.select(b, "high");
      h.fail("model_set");
      const read = h.last();
      expect(h.config.project(status(d, "high", 21))).toMatchObject({ model: a, thinking_level: "medium", usage: { output: 21 } });
      expect(h.settled).not.toHaveBeenCalled();
      expect(h.confirmed).not.toHaveBeenCalled();
      h.read(actual, "high");
      // D 的推送在查账出站后才到；不一致时须以覆盖这次推送的新读取为准。
      if (actual !== d) {
        expect(h.settled).not.toHaveBeenCalled();
        expect(h.confirmed).not.toHaveBeenCalled();
        expect(h.last()).not.toBe(read);
        h.read(actual, "high");
      }
      expect(h.config.actual).toMatchObject({ model: actual, thinking: "high" });
      if (notice) expect(h.config.takeNotice()).toMatchObject({ kind: notice, actual: { model: actual } });
      else expect(h.config.takeNotice()).toBeUndefined();
      expect(h.read(b, "low", undefined, read)).toBe(false);
      expect(h.messages()).toEqual(actual === d ? ["model_set", "list_models"] : ["model_set", "list_models", "list_models"]);
      expect(h.settled).toHaveBeenCalledExactlyOnceWith(true);
    });

  test.each(["timeout", "no current", "missing PM channel", "stale PM"] as const)(
    "never releases a send after %s during readback, and late replies do not revive it", (failure) => {
      const h = setup();
      h.config.select(b);
      const write = h.last();
      vi.advanceTimersByTime(timeout);
      const read = h.last();
      if (failure === "timeout") vi.advanceTimersByTime(timeout);
      else if (failure === "no current") h.read(undefined, "off");
      else h.read(pm, "low", failure === "stale PM" ? { ...nextGroup, stale: true } : { groupId: "new", stale: false });
      expect(h.config.view).toMatchObject({ unverified: true, changing: false, status: "error" });
      expect(h.config.takeNotice()?.kind).toBe("unknown");
      expect(h.modelOk(b, "high", write)).toBe(false);
      expect(h.read(b, "high", undefined, read)).toBe(false);
      expect(h.config.select(c)).toBe(false);
      expect(h.messages()).toEqual(["model_set", "list_models"]);
      expect(h.settled).toHaveBeenCalledExactlyOnceWith(false);
    });

  test("a Host rejection of B's scoped level follows actual D without retargeting the level", () => {
    const h = setup();
    h.config.select(b);
    h.config.select(b, "high");
    h.modelOk(b, "low");
    expect(h.last()).toMatchObject({ type: "thinking_set", provider: b.provider, model_id: b.id, level: "high" });
    const error: ServerFrame = { ...reply(h.last()), type: "protocol_error", code: "invalid_message", message: "model changed" };
    expect(h.config.receive(error)).toBe(true);
    h.read(d, "medium");
    expect(h.config.takeNotice()).toMatchObject({ kind: "adjusted", actual: { model: d, thinking: "medium" } });
    expect(h.messages()).toEqual(["model_set", "thinking_set", "list_models"]);
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(true);
  });

  test("coalesces delayed status conflicts; config stays High while usage advances, then follows actual D", () => {
    const h = setup();
    h.config.select(a, "high");
    h.thinkingOk("high");
    h.settled.mockClear();
    h.confirmed.mockClear();
    for (const usage of [1, 2, 3]) {
      expect(h.config.project(status(a, "medium", usage))).toMatchObject({ model: a, thinking_level: "high", usage: { output: usage } });
    }
    expect(h.messages()).toEqual(["thinking_set", "list_models"]);
    expect(h.confirmed).not.toHaveBeenCalled();
    expect(h.settled).not.toHaveBeenCalled();
    h.read(d, "low");
    expect(h.confirmed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: d, thinking: "low" }));
    expect(h.config.project(status(d, "low", 4))).toMatchObject({ thinking_level: "low", usage: { output: 4 } });
    expect(h.messages()).toEqual(["thinking_set", "list_models"]);
  });

  test("a different conflict that arrived after readback started must be checked before handoff", () => {
    const h = setup();
    h.config.select(b);
    h.fail('model_set');
    const previous = h.last();
    h.config.project(status(d, 'low'));
    h.read(a, 'medium');
    expect(h.messages()).toEqual(['model_set', 'list_models', 'list_models']);
    expect(h.confirmed).not.toHaveBeenCalled();
    expect(h.settled).not.toHaveBeenCalled();
    expect(h.read(a, 'medium', undefined, previous)).toBe(false);
    h.config.project(status(d, 'low', 1));
    h.read(d, 'low');
    expect(h.config.actual?.model).toEqual(d);
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(true);
    expect(h.messages()).toHaveLength(3);
  });

  test("a return to A while verifying D cannot leave the session on a stale D response", () => {
    const h = setup();
    h.config.project(status(d, "low"));
    h.config.project(status(a, "medium"));
    h.read(d, "low");
    expect(h.settled).not.toHaveBeenCalled();
    expect(h.messages()).toEqual(["list_models", "list_models"]);
    h.read(a, "medium");
    expect(h.config.actual?.model).toEqual(a);
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(true);
  });

  test("usage-only updates do not restart a conflict already verified on this channel", () => {
    const h = setup(a, "high");
    h.config.project(status(a, "medium", 1));
    expect(h.messages()).toEqual(["list_models"]);
    h.read(a, "high");
    for (const usage of [2, 3]) {
      expect(h.config.project(status(a, "medium", usage))).toMatchObject({ model: a, thinking_level: "high", usage: { output: usage } });
    }
    expect(h.messages()).toEqual(["list_models"]);
    h.config.project(status(d, "low", 4));
    expect(h.messages()).toEqual(["list_models", "list_models"]);
    h.read(d, "low");
    expect(h.config.actual).toMatchObject({ model: d, thinking: "low" });
  });

  test("a plain directory refresh already in flight cannot settle a newer status conflict", () => {
    const h = setup(a, "high");
    h.config.refresh();
    const oldList = h.last();
    expect(h.config.project(status(d, "low"))).toMatchObject({ model: a, thinking_level: "high" });
    expect(h.last()).toMatchObject({ type: "list_models" });
    expect(h.last().id).not.toBe(oldList.id);
    expect(h.read(a, "medium", undefined, oldList)).toBe(false);
    expect(h.config.actual).toMatchObject({ model: a, thinking: "high" });
    h.read(d, "low");
    expect(h.config.actual).toMatchObject({ model: d, thinking: "low" });
  });

  test("a stale PM push cannot initialize actual config", () => {
    const h = setup(null);
    h.config.project(status(pm, "medium", 0, { ...oldGroup, stale: true }));
    expect(h.config.actual).toBeUndefined();
    expect(h.confirmed).not.toHaveBeenCalled();
  });

  test("same PM model on a different verified group is not a fallback to the original line", () => {
    const h = setup(pm, "medium", oldGroup);
    const otherPmModel = model("b", "pm");
    h.config.select(otherPmModel);
    h.modelOk(otherPmModel, "high", h.last(), nextGroup);
    expect(h.confirmed).not.toHaveBeenCalled();
    expect(h.messages()).toEqual(["model_set", "list_models"]);
    h.read(pm, "low", nextGroup);
    expect(h.config.takeNotice()).toMatchObject({ kind: "changed", actual: { model: pm, binding: nextGroup } });
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(true);
  });

  test.each(["rejected", "not sent", "partial", "timeout", "invalid binding", "success", "closed"] as const)(
    "treats PM group switch %s independently of model choices and only verifies ambiguous results once", async (kind) => {
      const h = setup(pm, "medium", oldGroup);
      if (kind === "not sent") h.send.mockImplementationOnce(frame => { h.frames.push(frame); return false; });
      const result = h.config.group(selection).catch(() => null);
      const write = h.last();
      expect(write).toMatchObject({ type: "provider_select", provider_selection: selection });
      if (kind !== "not sent") {
        expect(h.config.grouping).toBe(true);
        expect(h.config.select(b)).toBe(false);
        expect(h.config.select(pm, "high")).toBe(false);
        await expect(h.config.group(selection)).rejects.toBeInstanceOf(Error);
      }
      if (kind === "rejected") h.config.receive({ ...reply(write), type: "protocol_error", code: "invalid_message", message: "busy" });
      if (kind === "closed") { h.current.mockReturnValue(null); h.config.close(); }
      const ok = { ...reply(write), type: "action_ok", action: "provider_select", provider_binding: nextGroup } as const;
      if (kind === "success") h.config.receive(ok);
      if (kind === "partial" || kind === "invalid binding") h.fail("provider_select");
      if (kind === "timeout") vi.advanceTimersByTime(timeout);
      const reads = kind === "partial" || kind === "timeout" || kind === "invalid binding" || kind === "success";
      if (reads) {
        expect(h.config.grouping).toBe(true);
        expect(h.config.select(b)).toBe(false);
        expect(h.config.receive(ok)).toBe(false);
        expect(h.settled).not.toHaveBeenCalled();
        h.read(pm, "low", kind === "timeout" ? oldGroup : kind === "invalid binding" ? { ...nextGroup, stale: true } : nextGroup);
      }
      expect(await result).toEqual(kind === "success" ? nextGroup : null);
      expect(h.config.grouping).toBe(false);
      vi.advanceTimersByTime(2 * timeout);
      expect(h.messages()).toEqual(reads ? ["provider_select", "list_models"] : ["provider_select"]);
      if (kind === "partial" || kind === "timeout") expect(h.config.takeNotice()).toMatchObject({ kind: "group",
        actual: { binding: kind === "timeout" ? oldGroup : nextGroup, thinking: "low" } });
      if (kind === "invalid binding") expect(h.config.unverified).toBe(true);
    });

  test.each(["original", "changed", "missing"] as const)("resume waits for the first matching list: %s", (kind) => {
    const h = setup(null);
    h.config.refresh();
    const request = h.last();
    expect(h.config.select(a, "high", true)).toBe(true);
    expect(h.config.receive({ ...list(request, a, "low"), in_reply_to: "old-list" })).toBe(false);
    expect(h.messages()).toEqual(["list_models"]);
    expect(h.settled).not.toHaveBeenCalled();
    h.read(kind === "original" ? a : kind === "changed" ? d : undefined, "low");
    if (kind === "original") {
      expect(h.last()).toMatchObject({ type: "thinking_set", provider: a.provider, model_id: a.id, level: "high" });
      expect(h.read(a, "low", undefined, request)).toBe(false);
      h.thinkingOk("high");
    } else {
      expect(h.config.takeNotice()?.kind).toBe(kind === "changed" ? "adjusted" : "unknown");
    }
    expect(h.messages()).toEqual(kind === "original" ? ["list_models", "thinking_set"] : ["list_models"]);
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(kind !== "missing");
  });
});
