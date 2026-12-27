import { realpathSync } from 'node:fs';
import { setGlobalProxyFromEnv } from 'node:http';
import type { AgentSession, AgentSessionEvent, AgentSessionRuntime, EventBus, ExtensionError, ExtensionUIContext, InputSource, SessionManager } from '@earendil-works/pi-coding-agent';
import { thinkingLevelSchema } from '@pi-air/protocol/session';
import type { createManagedProvider } from '@yefengr/pi-provider-manager/managed';
import { registerAirWorktree } from './managed-worktree.js';
import type { Delegation, ParentMessage } from '../daemon/supervisor-ipc.js';
import { parseHttpProxyUrl } from '../proxy-url.js';
import { worktreeLoader } from './managed-worktree-loader.js';
import { AIR_DELIVERY, airEnvironmentPrompt } from './system-prompt.js';
import { mcpCommandFactory } from './commands.js';
import { createPublishFileTool, type PublishFileToolOptions } from './files/publish-tool.js';
import { createHeadlessTheme } from './headless-theme.js';
import type { WorkspaceLifecycle } from './workspace-lifecycle.js';
import { resourceLoadFailed } from './session-reload.js';

export type WorkerInit = Omit<Extract<ParentMessage, { type: 'init' }>, 'type'>;
export type Sdk = typeof import('@earendil-works/pi-coding-agent');

export const managers = new WeakMap<AgentSession, ReturnType<typeof createManagedProvider>>();
export const sessionBuses = new WeakMap<AgentSession, EventBus>();

export class MissingCredentials extends Error {}

export function matchesDelegation(session: AgentSession, target: Delegation): boolean {
  return session.model?.provider === target.provider && session.model.id === target.model && session.thinkingLevel === target.thinking;
}

export async function planSession(init: WorkerInit): Promise<{ sdk: Sdk; fresh?: SessionManager; planned: string }> {
  if (realpathSync.native(process.cwd()) !== init.cwd || process.env.PI_CODING_AGENT_DIR !== init.agentDir) throw new Error('invalid context');
  const sdk = await import('@earendil-works/pi-coding-agent');
  if (init.sessionPath) return { sdk, planned: init.sessionPath };
  const fresh = sdk.SessionManager.create(init.cwd, undefined, { id: init.sessionId });
  const planned = fresh.getSessionFile();
  if (!planned) throw new Error('missing native path');
  return { sdk, fresh, planned };
}

type RuntimeHooks = { input?(source: InputSource): void; status?(payload: unknown): void; publication?: PublishFileToolOptions;
  workspace: WorkspaceLifecycle; };

function configureModelProxy(value: string | undefined): void {
  if (!value?.trim()) return;
  const proxy = parseHttpProxyUrl(value);
  if (!proxy) throw new Error('invalid Pi httpProxy');
  // SDK 不走 Pi CLI 的代理初始化。此设置只影响当前 Worker 进程。
  const proxyEnv = { HTTP_PROXY: proxy.href, HTTPS_PROXY: proxy.href };
  setGlobalProxyFromEnv(proxyEnv);
  Object.assign(process.env, proxyEnv);
}

export async function createRuntime(sdk: Sdk, init: WorkerInit, nativePath: string, fresh: SessionManager | undefined, hooks: RuntimeHooks): Promise<AgentSessionRuntime> {
  if (init.delegation && (!fresh || init.sessionPath)) throw new Error('delegation requires a new session');
  const sessionManager = fresh ?? sdk.SessionManager.open(nativePath);
  if (realpathSync.native(sessionManager.getCwd()) !== init.cwd || sessionManager.getSessionId() !== init.sessionId ||
      sessionManager.getSessionFile() !== nativePath) throw new Error('invalid native target');
  let leasedPath = nativePath;
  let leasedId = init.sessionId;
  let leasedCwd = init.cwd;
  // 加载用户扩展之前固定本次 Worker 的目录，重载时仍由 SDK 重新提供 base。
  const environment = airEnvironmentPrompt(init.agentDir, process.env.PI_AIR_DATA_ROOT);
  let proxyInitialized = false;
  return sdk.createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const directory = realpathSync.native(cwd);
    const nextPath = sessionManager.getSessionFile();
    const nextId = sessionManager.getSessionId();
    if (!nextPath || agentDir !== init.agentDir || directory !== realpathSync.native(sessionManager.getCwd())) throw new Error('invalid context');
    if (nextPath !== leasedPath || nextId !== leasedId) {
      // 此时 SDK 已清理旧会话，目标工具、配置与扩展均未装配。
      if (sessionStartEvent?.reason === 'resume') {
        await hooks.workspace.activate(leasedId, nextId, nextPath, directory);
        process.chdir(directory);
        leasedCwd = directory;
      } else throw new Error('unleased native target');
      leasedPath = nextPath;
      leasedId = nextId;
    }
    if (directory !== leasedCwd || realpathSync.native(process.cwd()) !== leasedCwd) throw new Error('unleased native directory');
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    if (!proxyInitialized) {
      configureModelProxy(settingsManager.getGlobalSettings().httpProxy);
      proxyInitialized = true;
    }
    const { createManagedProvider } = await import('@yefengr/pi-provider-manager/managed');
    const manager=createManagedProvider(agentDir,sessionManager===fresh?init.providerSelection:undefined);
    const eventBus = hooks.workspace.bus(sdk, nextId);
    const services = await sdk.createAgentSessionServices({
      cwd, agentDir, settingsManager,
      // 宿主持有总线，先绑定再加载扩展；/reload 仅注销旧扩展的订阅，不会注销宿主。
      resourceLoaderOptions: {
        ...worktreeLoader(sdk, cwd, agentDir, settingsManager),
        appendSystemPromptOverride: (base) => [...base, environment, AIR_DELIVERY],
        eventBus,
        extensionFactories: [
          registerAirWorktree,
          { name: 'pi-provider-manager', builtin: true, replaceable: false, factory: manager.extension },
          { name: 'pi-air-delivery', builtin: true, replaceable: false, factory: (pi) => {
            pi.on('input', (event) => { hooks.input?.(event.source); });
            if (hooks.publication) pi.registerTool(createPublishFileTool(hooks.publication));
            pi.events.on('pi-air:status', (payload) => hooks.status?.(payload));
          } },
          { name: 'codemode', factory: sdk.createCodemodeExtension(), builtin: true, replaceable: true },
          { name: 'tool-search', factory: sdk.createToolSearchExtension(), builtin: true, replaceable: true },
          mcpCommandFactory(sdk),
        ],
      },
    });
    const patterns = settingsManager.getEnabledModels();
    const scopedModels = patterns?.length ? (await sdk.resolveModelScopeWithDiagnostics(patterns, services.modelRuntime)).scopedModels : undefined;
    // 只在首次创建原生会话时应用选择；重载、恢复与工作树交接均以目标分支为准。
    const choice = sessionManager === fresh ? init.modelChoice : undefined;
    const target = choice ? { provider: choice.provider, model: choice.modelId, thinking: choice.thinkingLevel }
      : sessionManager === fresh ? init.delegation : undefined;
    let selection;
    if (target) {
      const models = scopedModels ? scopedModels.map(({ model }) => model) : await services.modelRuntime.getAvailable(target.provider);
      const model = models.find((candidate) => candidate.provider === target.provider && candidate.id === target.model);
      if (!model || (model.provider !== 'pm' && !await services.modelRuntime.checkAuth(model.provider))) throw new MissingCredentials();
      selection = { model, thinkingLevel: thinkingLevelSchema.parse(target.thinking) };
    }
    const resolved = await sdk.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, scopedModels, ...selection });
    managers.set(resolved.session,manager);
    sessionBuses.set(resolved.session, eventBus);
    if (target && !matchesDelegation(resolved.session, target)) {
      resolved.session.dispose();
      if (choice) throw new MissingCredentials();
      throw new Error('unsupported delegation');
    }
    return { ...resolved, services, diagnostics: services.diagnostics };
  }, { cwd: init.cwd, agentDir: init.agentDir, sessionManager });
}

function safeUi(sdk: Sdk, notice: () => void): ExtensionUIContext {
  const noop = () => undefined;
  const cancel = async () => { notice(); return undefined; };
  return {
    select: cancel, input: cancel, editor: cancel,
    confirm: async () => { notice(); return false; },
    custom: async () => { notice(); throw new Error('unsupported_ui'); },
    notify: noop, onTerminalInput: () => noop,
    setStatus: noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop, setWidget: noop, setFooter: noop, setHeader: noop, setTitle: noop,
    pasteToEditor: noop, setEditorText: noop, getEditorText: () => '', addAutocompleteProvider: noop,
    setEditorComponent: noop, getEditorComponent: noop,
    // 没有 TUI；用公开构造器给扩展提供完整的终端默认色，满足 SDK 1.10 的主题回退。
    theme: createHeadlessTheme(sdk),
    getAllThemes: () => [], getTheme: noop,
    setTheme: () => ({ success: false, error: 'unsupported_ui' }),
    getToolsExpanded: () => false, setToolsExpanded: noop,
  };
}

export async function bindRuntime(sdk: Sdk, runtime: AgentSessionRuntime, getLeasedPath: () => string | undefined, hooks: {
  notice(): void; shutdown(): void; working(value: boolean): void;
  workspace: WorkspaceLifecycle;
  event?(event: AgentSessionEvent): void;
  error?(error: ExtensionError): void;
  rebind?(session: AgentSession): void | Promise<void>;
}): Promise<() => void> {
  const uiContext = safeUi(sdk, hooks.notice);
  const denyReplacement = async () => { hooks.notice(); return { cancelled: true }; };
  let unsubscribe: (() => void) | undefined;
  const rebindSession = async (session: AgentSession) => {
    if (!session.sessionFile || session.sessionFile !== getLeasedPath()) throw new Error('unleased native target');
    unsubscribe?.();
    await hooks.rebind?.(session);
    let retryPending = false;
    unsubscribe = session.subscribe((event) => {
      if (event.type === 'agent_start') hooks.working(true);
      if (event.type === 'agent_end') {
        retryPending = event.willRetry === true;
        if (!retryPending) hooks.working(false);
      } else if (event.type === 'agent_settled' && retryPending) {
        // 取消重试等待时，SDK 可能不再发送 agent_end。
        retryPending = false;
        hooks.working(false);
      }
      hooks.event?.(event);
    });
    const switching = hooks.workspace.transferring;
    let startFailed = false;
    await session.bindExtensions({
      uiContext, mode: 'rpc', shutdownHandler: hooks.shutdown, onError: (error) => {
        if (error.event === 'session_start') startFailed = true;
        hooks.error?.(error);
      },
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(), newSession: denyReplacement, fork: denyReplacement,
        switchSession: (path, options) => hooks.workspace.open(session, path, options?.withSession),
        navigateTree: denyReplacement, reload: async () => hooks.notice(),
      },
    });
    // SDK 会收集部分资源及生命周期错误而不抛出；不能在不完整的目标环境里自动续跑。
    if (switching && (startFailed || resourceLoadFailed(session.resourceLoader))) throw new Error('workspace_rebind_failed');
  };
  runtime.setBeforeSessionInvalidate(() => hooks.workspace.invalidating());
  runtime.setRebindSession(rebindSession);
  await rebindSession(runtime.session);
  return () => unsubscribe?.();
}
