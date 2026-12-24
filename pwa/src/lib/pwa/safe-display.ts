import type { ProviderBinding } from '@pi-deck/protocol/control';
import { SESSION_STATUS_MAX_EXTENSIONS, sessionStatusExtensionSchema } from '@pi-deck/protocol/session';
import type { SavedExtension } from './display-snapshot';

// 扩展是自由文本，不能用启动参数的单斜杠检测：/compact、3 / 5 和 Git 分支都是合法内容。
const absolutePath = /(?:^|[\s"'`=:(\[{：])(?:[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:[^/\s]+\/|(?:Users|home|root|etc|tmp|var|private|opt|usr)(?:$|\s)))/i;
const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_)[a-z\d_-]{8,})|https?:\/\/[^\s/]+:[^\s/]+@/i;
const secretAssignment = /(?:\b(?:api[-_ ]?key|passw(?:or)?d|(?:access[-_ ]?|refresh[-_ ]?)?token|secret|authorization)|密码|密钥)["']?\s*[:=：]\s*\S+/i;

export function safeText(value?: string | null): string | undefined {
  if (typeof value !== 'string' || !value.trim() || absolutePath.test(value) || credential.test(value) || secretAssignment.test(value)) return;
  return value;
}

export function safeBinding(value?: ProviderBinding): ProviderBinding | undefined {
  if (!value) return;
  const { groupId, stale } = value;
  const groupName = groupId ? safeText(value.groupName) : undefined;
  const channel = groupId && !stale ? safeText(value.channel) : undefined;
  const imageAccount = groupId && !stale ? safeText(value.imageAccount) : undefined;
  return { groupId, stale, ...(groupName && { groupName }), ...(channel && { channel }), ...(imageAccount && { imageAccount }) };
}

const displayExtension = sessionStatusExtensionSchema.omit({ key: true });
export function safeExtensions(items: readonly SavedExtension[]): SavedExtension[] {
  if (!Array.isArray(items)) return [];
  return items.slice(0, SESSION_STATUS_MAX_EXTENSIONS).flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const { label, text, section, tone } = item;
    if (!safeText(label) || !safeText(text) || secretAssignment.test(`${label}: ${text}`)) return [];
    const parsed = displayExtension.safeParse({ label, text, ...(section !== undefined && { section }), ...(tone !== undefined && { tone }) });
    return parsed.success ? [parsed.data] : [];
  });
}
