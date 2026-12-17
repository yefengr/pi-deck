import { act as reactAct, StrictMode, useLayoutEffect } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import type { LaunchWireModel } from "@pi-deck/protocol/control";
import { ControlClient, ControlResponseError } from "../control/control-client";
import { previewKey, storePreview, useProjectLaunchCatalog } from "./use-project-launch-catalog";
import { draftChoice, savedPreview, switchLevel } from './project-model-choice';

type Catalog = ReturnType<typeof useProjectLaunchCatalog>;
type Scope = Parameters<typeof useProjectLaunchCatalog>[0];
type GetClient = Parameters<typeof useProjectLaunchCatalog>[1];
type Result<K extends "inspectProjectLaunch" | "listProjectModels" | "listProjectCommands"> = Awaited<ReturnType<ControlClient[K]>>;

const scope = {
  deviceId: btoa(String.fromCharCode(...new Uint8Array(32).fill(1))),
  projectId: "00000000-0000-4000-8000-000000000001",
  controlRuntimeId: "00000000-0000-4000-8000-000000000002",
};
const otherProject = { ...scope, projectId: "00000000-0000-4000-8000-000000000003" };
const nextRuntime = { ...scope, controlRuntimeId: "00000000-0000-4000-8000-000000000004" };
const nextCursor = "catalog_v1:next";

async function act(change: () => Promise<void>) {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  try { await reactAct(change); }
  finally { env.IS_REACT_ACT_ENVIRONMENT = previous; }
}

function model(id: string): LaunchWireModel {
  return {
    id, name: id, provider: "test", reasoning: true, context_window: 16_384, vision: false,
    available_thinking_levels: ["off", "medium"], thinking_level: "medium",
  };
}

function stubClient(clientScope = scope) {
  const client = new ControlClient({
    relay: { ownerId: "owner", state: "open", sendRoute: () => false, on: () => () => {} },
    deviceId: clientScope.deviceId,
    controlRuntimeId: clientScope.controlRuntimeId,
  });
  const inspect = vi.spyOn(client, "inspectProjectLaunch").mockResolvedValue({ has_commands: true });
  const models = vi.spyOn(client, "listProjectModels").mockResolvedValue({ items: [] });
  const commands = vi.spyOn(client, "listProjectCommands").mockResolvedValue({ commands: [], truncated: false });
  return { client, inspect, models, commands };
}

async function mount(initialScope: Scope, getClient: GetClient) {
  let state!: Catalog;
  function Harness({ selected }: { selected: Scope }) {
    const catalog = useProjectLaunchCatalog(selected, getClient);
    useLayoutEffect(() => { state = catalog; }, [catalog]);
    return null;
  }
  const tree = (selected: Scope) => <StrictMode><Harness selected={selected} /></StrictMode>;
  const screen = await render(tree(initialScope));
  return { state: () => state, select: (selected: Scope) => screen.rerender(tree(selected)) };
}

test('缓存只预览相同配对与项目，刷新不覆盖手选，失败不伪造失效', async () => {
  const pairedAt = '2026-12-17T00:00:00Z';
  const key = previewKey(scope.deviceId, scope.projectId, pairedAt);
  const saved = { provider: 'test', modelId: 'cached', groupId: null, thinkingLevel: 'medium' as const };
  const prior = { project_default: saved, default_model: model(saved.modelId), thinking_level: saved.thinkingLevel, has_commands: false };
  const { client, inspect } = stubClient();
  const refresh = Promise.withResolvers<Result<'inspectProjectLaunch'>>();
  inspect.mockReturnValueOnce(refresh.promise);
  await storePreview(key, prior);
  try {
    const app = await mount({ ...scope, pairedAt }, () => client);
    await vi.waitFor(() => expect(app.state()).toMatchObject({ launch: prior, launchStatus: 'loading' }));
    const chosen = model('manual');
    const preset = { key, model: chosen, overrides: { model: chosen, thinkingLevel: 'off' as const } };
    await act(async () => { refresh.resolve({ project_default: saved, default_unavailable: true, has_commands: false }); });
    const actual = draftChoice(app.state().launch, preset);
    expect(actual.model).toEqual(chosen);
    expect(actual.invalidDefault).toBeUndefined();
    expect(actual.start).toEqual({ model_choice: { ...saved, modelId: chosen.id, thinkingLevel: 'off' } });
    inspect.mockRejectedValue(new Error('offline'));
    for (const target of [{ ...scope, pairedAt: 're-paired' }, { ...otherProject, pairedAt }]) {
      await app.select(target);
      await vi.waitFor(() => expect(app.state()).toMatchObject({ launch: null, launchStatus: 'error' }));
    }
    await storePreview(key, prior);
    await app.select({ ...scope, pairedAt });
    await vi.waitFor(() => expect(app.state()).toMatchObject({ launch: prior, launchStatus: 'error' }));
  } finally { await storePreview(key, null); }
});

test('已确认的星标抢先于旧预览，在线会话的真实档位也能直接用于缓存', async () => {
  const { client, inspect } = stubClient();
  const launch = Promise.withResolvers<Result<'inspectProjectLaunch'>>();
  inspect.mockReturnValueOnce(launch.promise);
  const app = await mount(scope, () => client);
  const choice = { provider: 'test', modelId: 'confirmed', groupId: null, thinkingLevel: 'medium' as const };
  const live = { id: 'confirmed', provider: 'test', name: 'Confirmed', reasoning: true, context_window: 1000, vision: false };
  expect(savedPreview(choice, 'a'.repeat(64), live, undefined)).toBeUndefined();
  const saved = savedPreview(choice, 'a'.repeat(64), live, ['off', 'medium'])!;
  await act(async () => {
    app.state().confirmPreview(saved);
    launch.resolve({ default_model: model('old'), has_commands: true });
  });
  expect(app.state().launch).toMatchObject({ project_default: choice, default_model: { id: live.id, thinking_level: 'medium' } });
  expect(draftChoice(app.state().launch, { key: '', overrides: {} }).start).toEqual({ expected_default: choice });
});

test('手选思考档位保留原值，不可用时先向上，再退到最高支持档', () => {
  const next = { ...model('new'), available_thinking_levels: ['high', 'medium'] as LaunchWireModel['available_thinking_levels'] };
  expect(switchLevel(next, 'medium')).toBe('medium');
  expect(switchLevel(next, 'low')).toBe('medium');
  expect(switchLevel(next, 'xhigh')).toBe('high');
  expect(switchLevel(next, null)).toBe(next.thinking_level);
});

test("inspects on selection, loads both menus lazily, and caches even empty results", async () => {
  const { client, inspect, models, commands } = stubClient();
  const launch = Promise.withResolvers<Result<"inspectProjectLaunch">>();
  const modelPage = Promise.withResolvers<Result<"listProjectModels">>();
  const commandList = Promise.withResolvers<Result<"listProjectCommands">>();
  inspect.mockReturnValueOnce(launch.promise);
  models.mockReturnValueOnce(modelPage.promise);
  commands.mockReturnValueOnce(commandList.promise);
  const app = await mount(scope, () => client);
  const selectionSeq = app.state().selectionSeq;
  expect(inspect).toHaveBeenCalledExactlyOnceWith(scope.projectId);
  expect(app.state()).toMatchObject({ launchStatus: "loading", modelsStatus: "idle", commandsStatus: "idle" });
  expect(models).not.toHaveBeenCalled();
  expect(commands).not.toHaveBeenCalled();

  await act(async () => {
    app.state().openModels();
    app.state().openModels();
    app.state().openCommands();
    app.state().openCommands();
  });
  expect(app.state()).toMatchObject({ modelsStatus: "loading", commandsStatus: "loading" });
  expect(models).toHaveBeenCalledExactlyOnceWith(scope.projectId, undefined);
  expect(commands).toHaveBeenCalledExactlyOnceWith(scope.projectId);
  await act(async () => {
    launch.resolve({ has_commands: false });
    modelPage.resolve({ items: [] });
    commandList.resolve({ commands: [], truncated: false });
  });
  expect(app.state()).toMatchObject({
    launch: { has_commands: false }, launchStatus: "ready", models: [], modelsStatus: "ready", modelsHasMore: false,
    commands: [], commandsStatus: "ready", commandsTruncated: false,
  });
  await app.select({ ...scope });
  await act(async () => {
    app.state().openModels();
    app.state().loadMoreModels();
    app.state().openCommands();
  });
  expect(app.state().selectionSeq).toBe(selectionSeq);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(models).toHaveBeenCalledTimes(1);
  expect(commands).toHaveBeenCalledTimes(1);
});

test("retries a failed model continuation without losing rows and retries commands independently", async () => {
  const { client, models, commands } = stubClient();
  models.mockResolvedValueOnce({ items: [model("base")], next_cursor: nextCursor })
    .mockRejectedValueOnce(new ControlResponseError("runtime_error", "page unavailable"))
    .mockResolvedValueOnce({ items: [model("base"), model("next")] });
  commands.mockRejectedValueOnce(new ControlResponseError("runtime_error", "commands unavailable"))
    .mockResolvedValueOnce({ commands: [{ name: "review", source: "skill" }], truncated: true });
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openModels(); app.state().openCommands(); });
  expect(app.state()).toMatchObject({ modelsStatus: "ready", commandsStatus: "error" });
  await act(async () => { app.state().loadMoreModels(); app.state().loadMoreModels(); app.state().openCommands(); });
  expect(app.state()).toMatchObject({ models: [model("base")], modelsStatus: "error", modelsHasMore: true, commandsStatus: "error" });
  expect(commands).toHaveBeenCalledTimes(1);

  await act(async () => { app.state().retryModels(); app.state().retryCommands(); });
  expect(models.mock.calls).toEqual([[scope.projectId, undefined], [scope.projectId, nextCursor], [scope.projectId, nextCursor]]);
  expect(commands).toHaveBeenCalledTimes(2);
  expect(app.state()).toMatchObject({
    models: [model("base"), model("next")], modelsStatus: "ready", modelsHasMore: false,
    commands: [{ name: "review", source: "skill" }], commandsStatus: "ready", commandsTruncated: true,
  });
});

test("clears the old model page on invalid_cursor, restarts at the beginning once, then accepts a manual retry", async () => {
  const { client, models } = stubClient();
  const restart = Promise.withResolvers<Result<"listProjectModels">>();
  const invalidCursor = new ControlResponseError("invalid_cursor", "expired cursor");
  models.mockResolvedValueOnce({ items: [model("old")], next_cursor: nextCursor })
    .mockRejectedValueOnce(invalidCursor)
    .mockReturnValueOnce(restart.promise)
    .mockResolvedValueOnce({ items: [model("fresh")] });
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openModels(); });
  await act(async () => { app.state().loadMoreModels(); });
  expect(models.mock.calls).toEqual([[scope.projectId, undefined], [scope.projectId, nextCursor], [scope.projectId]]);
  expect(app.state()).toMatchObject({ models: [], modelsStatus: "loading", modelsHasMore: false });
  await act(async () => { restart.reject(invalidCursor); });
  expect(app.state()).toMatchObject({ models: [], modelsStatus: "error", modelsHasMore: false });
  expect(models).toHaveBeenCalledTimes(3);
  await act(async () => { app.state().retryModels(); });
  expect(models).toHaveBeenLastCalledWith(scope.projectId, undefined);
  expect(app.state()).toMatchObject({ models: [model("fresh")], modelsStatus: "ready", modelsHasMore: false });
});

test("drops late launch, command and continuation replies after switching A to B and back to A", async () => {
  const { client, inspect, models, commands } = stubClient();
  const launch = Promise.withResolvers<Result<"inspectProjectLaunch">>();
  const page = Promise.withResolvers<Result<"listProjectModels">>();
  const commandList = Promise.withResolvers<Result<"listProjectCommands">>();
  inspect.mockReturnValueOnce(launch.promise).mockResolvedValueOnce({ has_commands: false })
    .mockResolvedValueOnce({ has_commands: true, default_model: model("fresh") });
  models.mockResolvedValueOnce({ items: [model("base")], next_cursor: nextCursor }).mockReturnValueOnce(page.promise);
  commands.mockReturnValueOnce(commandList.promise);
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openModels(); app.state().openCommands(); });
  const before = app.state();
  await act(async () => { before.loadMoreModels(); });
  await app.select(otherProject);
  expect(app.state().selectionSeq).toBeGreaterThan(before.selectionSeq);
  expect(inspect).toHaveBeenLastCalledWith(otherProject.projectId);
  expect(app.state()).toMatchObject({ models: [], modelsStatus: "idle", modelsHasMore: false, commandsStatus: "idle" });
  await app.select({ ...scope });
  await act(async () => {
    launch.resolve({ has_commands: false, default_model: model("obsolete") });
    page.resolve({ items: [model("obsolete")] });
    commandList.resolve({ commands: [{ name: "obsolete", source: "skill" }], truncated: true });
  });
  expect(inspect.mock.calls).toEqual([[scope.projectId], [otherProject.projectId], [scope.projectId]]);
  expect(app.state()).toMatchObject({
    launch: { default_model: model("fresh") }, launchStatus: "ready", models: [], modelsStatus: "idle", modelsHasMore: false,
    commands: [], commandsStatus: "idle", commandsTruncated: false,
  });
});

test("uses the actual client identity, does not restart an obsolete cursor, and clears caches on disconnect", async () => {
  const first = stubClient();
  const replacement = stubClient();
  const reconnected = stubClient(nextRuntime);
  const page = Promise.withResolvers<Result<"listProjectModels">>();
  first.models.mockResolvedValueOnce({ items: [model("old")], next_cursor: nextCursor }).mockReturnValueOnce(page.promise);
  const pendingCommands = Promise.withResolvers<Result<"listProjectCommands">>();
  replacement.commands.mockReturnValueOnce(pendingCommands.promise);
  let client: ControlClient | null = first.client;
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openModels(); });
  const before = app.state();
  await act(async () => { before.loadMoreModels(); });
  client = replacement.client;
  await act(async () => {
    before.openCommands();
    page.reject(new ControlResponseError("invalid_cursor", "expired cursor"));
  });
  expect(first.models).toHaveBeenCalledTimes(2);
  expect(first.commands).not.toHaveBeenCalled();
  await app.select({ ...scope });
  expect(replacement.inspect).toHaveBeenCalledExactlyOnceWith(scope.projectId);
  expect(app.state()).toMatchObject({ models: [], modelsStatus: "idle", modelsHasMore: false });
  expect(app.state().selectionSeq).toBeGreaterThan(before.selectionSeq);
  await act(async () => { app.state().openCommands(); });
  client = null;
  await app.select(null);
  expect(app.state()).toMatchObject({ launch: null, launchStatus: "idle", modelsStatus: "idle", commandsStatus: "idle" });

  client = reconnected.client;
  await app.select(nextRuntime);
  await act(async () => { pendingCommands.resolve({ commands: [{ name: "obsolete", source: "prompt" }], truncated: true }); });
  expect(reconnected.inspect).toHaveBeenCalledExactlyOnceWith(scope.projectId);
  expect(app.state()).toMatchObject({ launchStatus: "ready", commandsStatus: "idle", commands: [], commandsTruncated: false });
});
