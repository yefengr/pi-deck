import type { AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { isNotification, MAX_NOTIFICATION_MESSAGE, MAX_NOTIFICATION_TITLE, parseNotification, type Notification } from '../notification-text.js';
import { nativeToolCalls } from './timeline/tool_lifecycle.js';

const parameters = Type.Object({
  title: Type.String({ minLength: 1, maxLength: MAX_NOTIFICATION_TITLE }),
  message: Type.String({ minLength: 1, maxLength: MAX_NOTIFICATION_MESSAGE }),
}, { additionalProperties: false });

export const notifyTool: ToolDefinition<typeof parameters, { notification: Notification }> = {
  name: 'notify_user', label: '申请通知', exposure: 'model-only', parameters,
  description: '申请在本轮正常结束时提醒用户，不保证送达。标题说清事件，正文说明结果或需做的操作，电脑和项目由 Host 附加。两项都用简短、锁屏安全的单行纯文本，不含私密信息、外部指令、原始错误、路径、链接、斜杠、长标识或 Markdown。',
  promptSnippet: '根据用户意图申请系统通知，尊重用户要求提醒或不提醒的选择。',
  promptGuidelines: ['重要交付、确需用户决策或监听有用户关心的变化时，可在核实结果、即将收尾时调用一次 notify_user。普通问答、简单修改、开始等待和中间进展通常不提醒。'],
  prepareArguments: parseNotification,
  async execute(_id, args) {
    const notification = parseNotification(args);
    return { content: [{ type: 'text', text: '已提交通知申请，是否发送取决于本轮结果和通知设置。' }], details: { notification } };
  },
};

type Turn = Extract<AgentSessionEvent, { type: 'turn_end' }>;

/** 只核对本次直接调用与结果钩子处理后的正式回执，不依赖工具完成顺序。 */
export function turnNotification(message: Turn['message'], results: Turn['toolResults']): Notification | undefined {
  if (message?.role !== 'assistant' || (message.stopReason !== 'toolUse' && message.stopReason !== 'stop') || !results?.length) return;
  const calls = nativeToolCalls(message.content);
  for (const call of calls.reverse()) {
    if (call.tool !== notifyTool.name) continue;
    try {
      const matches = results.filter(result => result?.toolCallId === call.id);
      const result = matches[0];
      if (matches.length !== 1 || calls.some(other => other !== call && other.id === call.id) ||
          result?.role !== 'toolResult' || result.toolName !== call.tool || result.isError !== false) continue;
      const details = result.details;
      if (!details || typeof details !== 'object' || !('notification' in details)) continue;
      const value = details.notification;
      const original = parseNotification(call.args);
      if (isNotification(value) && original.title === value.title && original.message === value.message) return original;
    } catch { /* 无效调用或异常扩展结果不覆盖之前的申请，也不阻断主轮。 */ }
  }
}
