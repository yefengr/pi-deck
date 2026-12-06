import { act as reactAct, StrictMode, useLayoutEffect } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import type { LaunchWireModel } from "@pi-deck/protocol/control";
import { ControlClient, ControlResponseError } from "../control/control-client";
import { useProjectLaunchCatalog } from "./use-project-launch-catalog";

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
