import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerManagedWorktree } from '@yefengr/pi-worktree/managed';
import { Type } from 'typebox';
import { autoSessionTitle } from './auto-session-title.js';

// 仅随本次工具调用传到同步认领的总线请求，不把标题拼入任务正文。
export const worktreeOptions = new AsyncLocalStorage<{ sessionName?: string; moveFiles?: unknown }>();

const rules = '主工作区默认负责全局调度，保留 BACKLOG、ROADMAP 等变更。创建实施工作树时，通过 moveFiles 移交当前事项的方案及专属资料。项目另有规定时从其规定，归属不明或文件混有其他事项改动时先询问，不自动拆分。';

export function registerAirWorktree(pi: ExtensionAPI): void {
  registerManagedWorktree({ ...pi, registerTool(tool) {
    if (tool.name !== 'worktree_create') return pi.registerTool(tool);
    if (!Type.IsObject(tool.parameters)) throw new Error('工作树创建参数格式无效');
    const sessionName = Type.Optional(Type.String({ description: '委派 task 时提供简短的会话标题，最多 30 字，避免路径和敏感信息。仅创建时省略。' }));
    const moveFiles = Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { minItems: 1, maxItems: 32,
      description: '仅带 task 从主工作区 HEAD 新建分支时传入。逐项列出已授权的项目相对文件路径；只移交未暂存修改或未忽略的新文件。接收后来源恢复基线或移走新增文件。' }));
    const task = { ...tool.parameters.properties.task, description: '仅委派时提供独立完整的背景、目标、方案路径、关键约束、可访问资料、验收要求，说明调度文档由主区维护。新会话不继承原聊天和未移交的本地变更，不依赖子树旧排期。' };
    const parameters = { ...tool.parameters, properties: { ...tool.parameters.properties, task, sessionName, moveFiles } };
    pi.registerTool({ ...tool, parameters, description: tool.description + rules,
      execute(id, params, signal, update, ctx) {
        const original = { ...params };
        const suggested = Reflect.get(original, 'sessionName');
        const files = Reflect.get(original, 'moveFiles');
        Reflect.deleteProperty(original, 'sessionName');
        Reflect.deleteProperty(original, 'moveFiles');
        const title = typeof suggested === 'string' ? autoSessionTitle(suggested) : undefined;
        // 原包仍严格校验其余参数，并负责认领与回执。
        return worktreeOptions.run({ sessionName: title, moveFiles: files }, () => tool.execute(id, original, signal, update, ctx));
      },
    });
  } });
}
