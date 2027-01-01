import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { displayNameSchema } from '@pi-air/protocol/outer';
import type { ClientFrame, ServerFrame } from '@pi-air/protocol/session';

export function displaySessionName(value: unknown): string | undefined {
  const parsed = displayNameSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readSessionName(session: AgentSession): string | undefined {
  return displaySessionName(session.sessionManager.getSessionName());
}

export function isSessionNameCommand(text: string): boolean {
  return text === '/name' || text.startsWith('/name ');
}

export function renameSession(session: AgentSession, frame: Extract<ClientFrame, { type: 'session_name_set' }>): ServerFrame {
  const direct = { protocol_version: WIRE_SESSION_VERSION, in_reply_to: frame.id, target_channel_id: frame.channel_id, action: 'session_name_set' as const };
  const failure = { ...direct, type: 'action_error' as const, error: '会话重命名未完成' };
  const name = displaySessionName(frame.session_name.trim());
  if (name === undefined) return failure;
  try {
    // 只修改当前原生会话；尚无对话消息时 Pi 会延迟落盘。
    if (session.sessionManager.getSessionName() !== name) session.setSessionName(name);
    const actual = readSessionName(session);
    return actual === undefined ? failure : { ...direct, type: 'action_ok', session_id: session.sessionId, session_name: actual };
  } catch { return failure; }
}
