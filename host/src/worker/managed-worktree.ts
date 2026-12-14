import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerManagedWorktree } from '@yefengr/pi-worktree/managed';
import { Type } from 'typebox';
import { autoSessionTitle } from './auto-session-title.js';

// 仅随本次工具调用传到同步认领的总线请求，不把标题拼入任务正文。
export const worktreeTitle = new AsyncLocalStorage<string | undefined>();

export function registerDeckWorktree(pi: ExtensionAPI): void {
  registerManagedWorktree({ ...pi, registerTool(tool) {
    if (tool.name !== 'worktree_create') return pi.registerTool(tool);
    if (!Type.IsObject(tool.parameters)) throw new Error('工作树创建参数格式无效');
    const sessionName = Type.Optional(Type.String({ description: '委派 task 时提供简短的会话标题，最多 30 字，避免路径和敏感信息。仅创建时省略。' }));
    const parameters = { ...tool.parameters, properties: { ...tool.parameters.properties, sessionName } };
    pi.registerTool({ ...tool, parameters,
      execute(id, params, signal, update, ctx) {
        const original = { ...params };
        const suggested = Reflect.get(original, 'sessionName');
        Reflect.deleteProperty(original, 'sessionName');
        const title = typeof suggested === 'string' ? autoSessionTitle(suggested) : undefined;
        // 原包仍严格校验其余参数，并负责认领与回执。
        return worktreeTitle.run(title, () => tool.execute(id, original, signal, update, ctx));
      },
    });
  } });
}
