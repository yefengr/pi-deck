import { act as reactAct, StrictMode, useLayoutEffect } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { MAX_LAUNCH_COMMANDS, type LaunchWireModel } from "@pi-deck/protocol/control";
import { ControlClient, ControlResponseError } from "../control/control-client";
import { previewKey, storePreview, useProjectLaunchCatalog } from "./use-project-launch-catalog";
import { draftChoice, savedPreview, switchLevel } from './project-model-choice';
import { getPwaDatabase } from './db';
import { projectQuotaPrefix } from './project-quota-key';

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
const group = { groupId: '00000000-0000-4000-8000-000000000005', revision: 'a'.repeat(64) };
const providerPreview = { groupName: 'Current group', imageAccount: 'Images' };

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

function command(name: string) {
  return { name, source: "skill" as const, description: `${name}\n说明` };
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

test('仅本次检查明确无命令才跳过请求；检查中失权不发布旧目录', async () => {
  const { client, inspect, commands } = stubClient();
  inspect.mockResolvedValueOnce({ has_commands: false });
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openCommands(); });
  expect(commands).not.toHaveBeenCalled();
  expect(app.state()).toMatchObject({ commands: [], commandsStatus: 'ready' });
  const pending = Promise.withResolvers<Result<'inspectProjectLaunch'>>();
  inspect.mockReturnValue(pending.promise);
  const first = Promise.withResolvers<Result<'listProjectCommands'>>();
  commands.mockReturnValue(first.promise);
  await app.select({ ...scope, controlRuntimeId: 'changed' });
  await act(async () => { app.state().openCommands(); });
  expect(commands).toHaveBeenCalledTimes(1);
  await act(async () => { pending.reject(new ControlResponseError('unauthorized', 'inspect')); });
  await act(async () => { first.resolve({ commands: [command('old')], truncated: false, next_cursor: 'old:1' }); });
  expect(commands).toHaveBeenCalledTimes(1);
  expect(app.state()).toMatchObject({ commands: [], commandsStatus: 'error' });
});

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
    const chosen: LaunchWireModel = { ...model('manual'), provider: 'pm', channel: { kind: 'api_key', name: 'Chosen' } };
    const preset = { key, model: chosen, selection: group, overrides: { model: chosen, thinkingLevel: 'off' as const } };
    await act(async () => { refresh.resolve({ project_default: saved, default_unavailable: true, has_commands: false }); });
    expect(draftChoice(app.state().launch, { key, overrides: {} }).invalidDefault).toEqual(saved);
    const actual = draftChoice(app.state().launch, preset);
    expect(actual).toMatchObject({ model: chosen, thinking: 'off', selection: group });
    expect(actual.invalidDefault).toBeUndefined();
    expect(actual.start).toEqual({ model_choice: { groupId: group.groupId, provider: chosen.provider, modelId: chosen.id, thinkingLevel: 'off' },
      provider_selection: group });
    await vi.waitFor(async () => expect(await getPwaDatabase().settings.get(key)).toBeUndefined());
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

test.each(['unauthorized', 'project_unavailable'] as const)('控制端明确拒绝项目（%s）后清除同一配对的默认和组额度', async (code) => {
  const pairedAt = `${code}-pairing`;
  const key = previewKey(scope.deviceId, scope.projectId, pairedAt);
  const quotaPrefix = projectQuotaPrefix(scope.deviceId, pairedAt, scope.projectId);
  const quotaKeys = [`${quotaPrefix}a`, `${quotaPrefix}b`];
  const unaffected = `${projectQuotaPrefix(scope.deviceId, pairedAt, `${scope.projectId}:other`)}a`;
  const settings = getPwaDatabase().settings;
  const { client, inspect } = stubClient();
  const launch = Promise.withResolvers<Result<'inspectProjectLaunch'>>();
  const prior = { project_default: { provider: 'test', modelId: 'prior', groupId: null, thinkingLevel: 'medium' as const },
    default_model: model('prior'), has_commands: false };
  inspect.mockReturnValueOnce(launch.promise).mockRejectedValueOnce(new Error('offline'));
  await storePreview(key, prior);
  await settings.bulkPut([...quotaKeys, unaffected].map(key => ({ key, value: '{}' })));
  try {
    const app = await mount({ ...scope, pairedAt }, () => client);
    await vi.waitFor(() => expect(app.state()).toMatchObject({ launch: prior, launchStatus: 'loading' }));
    await act(async () => { launch.reject(new ControlResponseError(code, 'not allowed')); });
    expect(app.state()).toMatchObject({ launch: null, launchStatus: 'error' });
    await vi.waitFor(async () => expect(await settings.bulkGet([key, ...quotaKeys])).toEqual([undefined, undefined, undefined]));
    await act(async () => { app.state().confirmPreview(prior); });
    expect(app.state()).toMatchObject({ launch: null, launchStatus: 'error' });
    expect(await settings.get(key)).toBeUndefined();
    expect(await settings.get(unaffected)).toBeDefined();
    await settings.put({ key: quotaKeys[0]!, value: '{}' });
    await app.select({ ...scope, pairedAt, version: 1 });
    expect(app.state()).toMatchObject({ launch: null, launchStatus: 'error' });
    expect(await settings.get(quotaKeys[0]!)).toBeDefined();
  } finally { await settings.bulkDelete([key, ...quotaKeys, unaffected]); }
});

test('保存项目默认只缓存匹配字段，保留本次 Git，旧检查不能倒灌默认', async () => {
  const pairedAt = 'confirmed-pairing';
  const key = previewKey(scope.deviceId, scope.projectId, pairedAt);
  const { client, inspect } = stubClient();
  const launch = Promise.withResolvers<Result<'inspectProjectLaunch'>>();
  inspect.mockReturnValueOnce(launch.promise);
  const app = await mount({ ...scope, pairedAt, selection: group }, () => client);
  const choice = { provider: 'pm', modelId: 'confirmed', groupId: group.groupId, thinkingLevel: 'medium' as const };
  const channel = { kind: 'codex' as const, name: 'Chosen' };
  const live = { ...model(choice.modelId), provider: 'pm', channel, irrelevant: 'not-in-cache' };
  expect(savedPreview(choice, group.revision, live, undefined)).toBeUndefined();
  const saved = savedPreview(choice, group.revision, live, ['off', 'medium'])!;
  expect(saved.default_model).not.toHaveProperty('irrelevant');
  try {
    await act(async () => {
      app.state().confirmPreview({ ...saved, provider_preview: providerPreview });
      launch.resolve({ default_model: model('old'), has_commands: true, branch: 'feature/preview' });
    });
    expect(app.state().launch).toMatchObject({ project_default: choice, default_model: { id: live.id, thinking_level: 'medium', channel },
      branch: 'feature/preview', has_commands: true, provider_preview: providerPreview });
    expect(draftChoice(app.state().launch, { key: '', overrides: {} }).start).toEqual({ expected_default: choice, provider_selection: group });
    const revisedChoice = { ...choice, thinkingLevel: 'off' as const };
    const revised = savedPreview(revisedChoice, group.revision, live, ['off', 'medium'])!;
    await act(async () => { app.state().confirmPreview(revised); });
    expect(app.state().launch).toMatchObject({ project_default: revisedChoice, branch: 'feature/preview', provider_preview: providerPreview });
    const cachedEntry = await getPwaDatabase().settings.get(key);
    expect(cachedEntry).toBeDefined();
    expect(JSON.parse(cachedEntry!.value)).toEqual({ project_default: revisedChoice, default_model: { ...revised.default_model },
      has_commands: true, provider_selection: group, provider_preview: providerPreview, thinking_level: 'off' });
  } finally { await storePreview(key, null); }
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

test('命令串行取完才发布，保留描述、顺序和来源截断状态', async () => {
  const { client, models, commands } = stubClient();
  const first = Promise.withResolvers<Result<'listProjectCommands'>>();
  const last = Promise.withResolvers<Result<'listProjectCommands'>>();
  commands.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openCommands(); });
  expect(commands).toHaveBeenCalledExactlyOnceWith(scope.projectId);
  await act(async () => { first.resolve({ commands: [command('review')], truncated: true, next_cursor: nextCursor }); });
  expect(commands.mock.calls).toEqual([[scope.projectId], [scope.projectId, nextCursor]]);
  expect(app.state()).toMatchObject({ commands: [], commandsStatus: 'loading', commandsTruncated: false });
  await act(async () => { last.resolve({ commands: [{ ...command('outline'), source: 'prompt' }], truncated: true }); });
  expect(app.state()).toMatchObject({ commands: [command('review'), { ...command('outline'), source: 'prompt' }],
    commandsStatus: 'ready', commandsTruncated: true });
  await act(async () => { app.state().openCommands(); });
  expect(commands).toHaveBeenCalledTimes(2);
  expect(models).not.toHaveBeenCalled();
});

test('命令续页游标失效时丢弃整轮，重取的分页不混入旧目录', async () => {
  const { client, commands } = stubClient();
  const restart = Promise.withResolvers<Result<'listProjectCommands'>>();
  const freshCursor = 'commands_v1:fresh';
  commands.mockResolvedValueOnce({ commands: [command('old')], truncated: true, next_cursor: nextCursor })
    .mockRejectedValueOnce(new ControlResponseError('invalid_cursor', 'expired cursor'))
    .mockReturnValueOnce(restart.promise)
    .mockResolvedValueOnce({ commands: [command('last')], truncated: false });
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openCommands(); });
  expect(commands.mock.calls).toEqual([[scope.projectId], [scope.projectId, nextCursor], [scope.projectId]]);
  expect(app.state()).toMatchObject({ commands: [], commandsStatus: 'loading', commandsTruncated: false });
  await act(async () => { restart.resolve({ commands: [command('fresh')], truncated: false, next_cursor: freshCursor }); });
  expect(commands).toHaveBeenLastCalledWith(scope.projectId, freshCursor);
  expect(app.state()).toMatchObject({ commands: [command('fresh'), command('last')], commandsStatus: 'ready', commandsTruncated: false });
});

test('两轮命令续页均失效时等待手动重试', async () => {
  const { client, commands } = stubClient();
  const invalid = new ControlResponseError('invalid_cursor', 'expired cursor');
  const secondCursor = 'commands_v1:second';
  commands.mockResolvedValueOnce({ commands: [command('old')], truncated: false, next_cursor: nextCursor })
    .mockRejectedValueOnce(invalid)
    .mockResolvedValueOnce({ commands: [command('restarted')], truncated: false, next_cursor: secondCursor })
    .mockRejectedValueOnce(invalid)
    .mockResolvedValueOnce({ commands: [command('manual')], truncated: false });
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openCommands(); });
  expect(commands.mock.calls).toEqual([[scope.projectId], [scope.projectId, nextCursor], [scope.projectId], [scope.projectId, secondCursor]]);
  expect(app.state()).toMatchObject({ commands: [], commandsStatus: 'error', commandsTruncated: false });
  await act(async () => { app.state().openCommands(); app.state().retryCommands(); app.state().retryCommands(); });
  expect(commands).toHaveBeenCalledTimes(5);
  expect(commands).toHaveBeenLastCalledWith(scope.projectId);
  expect(app.state()).toMatchObject({ commands: [command('manual')], commandsStatus: 'ready', commandsTruncated: false });
});

const secondCommandCursor = 'commands_v1:second';
test.each([
  { title: '首页为空但有续页', pages: [{ commands: [], next_cursor: nextCursor }], cursors: [] },
  { title: '续页不含命令', pages: [{ commands: [command('first')], next_cursor: nextCursor }, { commands: [] }], cursors: [nextCursor] },
  { title: '游标循环', pages: [{ commands: [command('first')], next_cursor: nextCursor },
    { commands: [command('second')], next_cursor: secondCommandCursor }, { commands: [command('third')], next_cursor: nextCursor }],
  cursors: [nextCursor, secondCommandCursor] },
  { title: '合计超过目录上限', pages: [{ commands: Array.from({ length: MAX_LAUNCH_COMMANDS - 1 }, (_, i) => command(`skill-${i}`)),
    next_cursor: nextCursor }, { commands: [command('extra-1'), command('extra-2')] }], cursors: [nextCursor] },
])('命令分页异常不发布半份目录：$title', async ({ pages, cursors }) => {
  const { client, commands } = stubClient();
  for (const page of pages) commands.mockResolvedValueOnce({ ...page, truncated: false });
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openCommands(); });
  expect(commands.mock.calls).toEqual([[scope.projectId], ...cursors.map(cursor => [scope.projectId, cursor])]);
  expect(app.state()).toMatchObject({ commands: [], commandsStatus: 'error', commandsTruncated: false });
});

test.each([
  { title: '换项目', target: otherProject, expired: false },
  { title: '换请求代次', target: { ...scope, version: 1 }, expired: true },
])('命令续页在$title 后失效，不追加也不重启', async ({ target, expired }) => {
  const { client, commands } = stubClient();
  const old = Promise.withResolvers<Result<'listProjectCommands'>>();
  commands.mockResolvedValueOnce({ commands: [command('old-first')], truncated: false, next_cursor: nextCursor })
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ commands: [command('fresh')], truncated: false });
  const app = await mount(scope, () => client);
  await act(async () => { app.state().openCommands(); });
  const selectionSeq = app.state().selectionSeq;
  await app.select(target);
  expect(app.state().selectionSeq).toBeGreaterThan(selectionSeq);
  expect(app.state()).toMatchObject({ commands: [], commandsStatus: 'idle', commandsTruncated: false });
  await act(async () => {
    app.state().openCommands();
    if (expired) old.reject(new ControlResponseError('invalid_cursor', 'expired cursor'));
    else old.resolve({ commands: [command('old-next')], truncated: true, next_cursor: secondCommandCursor });
  });
  expect(commands.mock.calls).toEqual([[scope.projectId], [scope.projectId, nextCursor], [target.projectId]]);
  expect(app.state()).toMatchObject({ commands: [command('fresh')], commandsStatus: 'ready', commandsTruncated: false });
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
    commandList.resolve({ commands: [{ name: "obsolete", source: "skill" }], truncated: true, next_cursor: nextCursor });
  });
  expect(commands).toHaveBeenCalledExactlyOnceWith(scope.projectId);
  expect(inspect.mock.calls).toEqual([[scope.projectId], [otherProject.projectId], [scope.projectId]]);
  expect(app.state()).toMatchObject({
    launch: { default_model: model("fresh") }, launchStatus: "ready", models: [], modelsStatus: "idle", modelsHasMore: false,
    commands: [], commandsStatus: "idle", commandsTruncated: false,
  });
});

test('同工作区切组不重读 Git，请求期间仅沿用分支，不沿用旧组或渠道', async () => {
  const { client, inspect } = stubClient();
  const workspace = { ...scope, worktreeId: '2'.repeat(64) };
  const delayed = Promise.withResolvers<Result<'inspectProjectLaunch'>>();
  inspect.mockResolvedValueOnce({ branch: 'topic', has_commands: false, provider_preview: { groupName: 'Old' } })
    .mockReturnValueOnce(delayed.promise);
  const app = await mount(workspace, () => client);
  await app.select({ ...workspace, selection: group });
  expect(inspect).toHaveBeenLastCalledWith(scope.projectId, group, workspace.worktreeId, true);
  expect(app.state().launch).toEqual({ branch: 'topic' });
  await act(async () => delayed.resolve({ has_commands: false, provider_selection: group, provider_preview: providerPreview }));
  expect(app.state().launch).toMatchObject({ branch: 'topic', provider_preview: providerPreview });
});

test('切换工作树立即隔离分支和请求，旧确认不能覆盖当前目录或缓存', async () => {
  const pairedAt = 'worktree-pairing';
  const main = { ...scope, pairedAt };
  const first = { ...main, worktreeId: '1'.repeat(64) };
  const second = { ...main, worktreeId: '2'.repeat(64) };
  const key = previewKey(scope.deviceId, scope.projectId, pairedAt);
  const { client, inspect, models, commands } = stubClient();
  const delayed = Promise.withResolvers<Result<'inspectProjectLaunch'>>();
  const choice = { provider: 'pm', modelId: 'chosen', groupId: group.groupId, thinkingLevel: 'medium' as const };
  const saved = { project_default: choice, default_model: { ...model(choice.modelId), provider: 'pm',
    channel: { kind: 'api_key' as const, name: 'Team key' } }, provider_selection: group, provider_preview: providerPreview,
    thinking_level: choice.thinkingLevel, has_commands: false };
  inspect.mockResolvedValueOnce({ ...saved, branch: 'main' }).mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce({ ...saved, branch: 'feature/second' }).mockRejectedValueOnce(new Error('offline'));
  try {
    const app = await mount(main, () => client);
    expect(app.state().launch?.branch).toBe('main');
    await app.select(first);
    const old = app.state();
    expect(old.launchStatus).toBe('loading');
    expect(old.launch?.branch).toBeUndefined();
    await app.select(second);
    await act(async () => {
      old.confirmPreview({ ...saved, provider_preview: { groupName: 'Obsolete' } });
      delayed.resolve({ ...saved, branch: 'obsolete', provider_preview: { groupName: 'Obsolete' } });
    });
    expect(app.state().selectionSeq).toBeGreaterThan(old.selectionSeq);
    expect(app.state().launch).toMatchObject({ ...saved, branch: 'feature/second' });
    await app.select({ ...first, version: 1 });
    await vi.waitFor(() => expect(app.state()).toMatchObject({ launch: saved, launchStatus: 'error' }));
    expect(app.state().launch?.branch).toBeUndefined();
    expect(inspect.mock.calls).toEqual([[scope.projectId], [scope.projectId, undefined, first.worktreeId],
      [scope.projectId, undefined, second.worktreeId], [scope.projectId, undefined, first.worktreeId]]);
    expect(models).not.toHaveBeenCalled();
    expect(commands).not.toHaveBeenCalled();
  } finally { await storePreview(key, null); }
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
