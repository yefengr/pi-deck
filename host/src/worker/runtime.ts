import { realpathSync } from 'node:fs';
import type { AgentSession, AgentSessionRuntime, ExtensionUIContext, SessionManager } from '@earendil-works/pi-coding-agent';

export type WorkerInit = { cwd: string; agentDir: string; sessionId: string; sessionPath?: string };
export type Sdk = typeof import('@earendil-works/pi-coding-agent');

export class MissingCredentials extends Error {}

export async function planSession(init: WorkerInit): Promise<{ sdk: Sdk; fresh?: SessionManager; planned: string }> {
  if (realpathSync(process.cwd()) !== init.cwd || process.env.PI_CODING_AGENT_DIR !== init.agentDir) throw new Error('invalid context');
  const sdk = await import('@earendil-works/pi-coding-agent');
  if (init.sessionPath) return { sdk, planned: init.sessionPath };
  const fresh = sdk.SessionManager.create(init.cwd, undefined, { id: init.sessionId });
  const planned = fresh.getSessionFile();
  if (!planned) throw new Error('missing native path');
  return { sdk, fresh, planned };
}

export async function createRuntime(sdk: Sdk, init: WorkerInit, nativePath: string, fresh?: SessionManager): Promise<AgentSessionRuntime> {
  const sessionManager = fresh ?? sdk.SessionManager.open(nativePath);
  if (realpathSync(sessionManager.getCwd()) !== init.cwd || sessionManager.getSessionId() !== init.sessionId ||
      sessionManager.getSessionFile() !== nativePath) throw new Error('invalid native target');
  return sdk.createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    if (realpathSync(cwd) !== init.cwd || agentDir !== init.agentDir || sessionManager.getSessionFile() !== nativePath ||
        sessionManager.getSessionId() !== init.sessionId) throw new Error('unleased native target');
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    const services = await sdk.createAgentSessionServices({
      cwd, agentDir, settingsManager,
      resourceLoaderOptions: { extensionFactories: [
        { name: 'codemode', factory: sdk.createCodemodeExtension(), builtin: true, replaceable: true },
        { name: 'tool-search', factory: sdk.createToolSearchExtension(), builtin: true, replaceable: true },
        { name: 'mcp', factory: sdk.createMcpExtension(), builtin: true, replaceable: true },
      ] },
    });
    const patterns = settingsManager.getEnabledModels();
    const scopedModels = patterns?.length ? (await sdk.resolveModelScopeWithDiagnostics(patterns, services.modelRuntime)).scopedModels : undefined;
    const resolved = await sdk.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, scopedModels });
    return { ...resolved, services, diagnostics: services.diagnostics };
  }, { cwd: init.cwd, agentDir: init.agentDir, sessionManager, sessionStartEvent: { type: 'session_start', reason: init.sessionPath ? 'resume' : 'startup' } });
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
    // 没有 TUI；用公开构造器给扩展提供终端默认色，满足 SDK 1.7 的主题回退。
    theme: new sdk.Theme({ muted: '', text: '', thinkingXhigh: '' } as ConstructorParameters<Sdk['Theme']>[0],
      { selectedBg: '' } as ConstructorParameters<Sdk['Theme']>[1], '256color'),
    getAllThemes: () => [], getTheme: noop,
    setTheme: () => ({ success: false, error: 'unsupported_ui' }),
    getToolsExpanded: () => false, setToolsExpanded: noop,
  };
}

export async function bindRuntime(sdk: Sdk, runtime: AgentSessionRuntime, nativePath: string, hooks: {
  notice(): void; shutdown(): void; working(value: boolean): void;
}): Promise<() => void> {
  const uiContext = safeUi(sdk, hooks.notice);
  const denyReplacement = async () => { hooks.notice(); return { cancelled: true }; };
  let unsubscribe: (() => void) | undefined;
  const rebindSession = async (session: AgentSession) => {
    if (session.sessionFile !== nativePath) throw new Error('unleased native target');
    unsubscribe?.();
    unsubscribe = session.subscribe((event) => {
      if (event.type === 'agent_start') hooks.working(true);
      if (event.type === 'agent_end') hooks.working(false);
    });
    await session.bindExtensions({
      uiContext, mode: 'rpc', shutdownHandler: hooks.shutdown, onError: () => undefined,
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(), newSession: denyReplacement, fork: denyReplacement,
        switchSession: denyReplacement, navigateTree: denyReplacement, reload: async () => hooks.notice(),
      },
    });
  };
  runtime.setRebindSession(rebindSession);
  await rebindSession(runtime.session);
  return () => unsubscribe?.();
}
