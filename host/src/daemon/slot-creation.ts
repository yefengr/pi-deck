import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import type { PersistentIdentities } from './filesystem-identity.js';
import { firstLineAsync, parseSessionCreatedAt } from './session-header.js';
import type { Slot } from './store-types.js';
import { isUnwrittenSessionPath, readRegisteredSessionFile, type RegisteredReadPath } from './supervisor-paths.js';

export type SlotCreationTime = { milliseconds: number; isCurrent: () => boolean };
type SlotCreationReadPlan = { file: RegisteredReadPath; sessionId: string } | SlotCreationTime;

export function prepareSlotCreationRead(slot: Slot, sessionsRoot: string, pending: number | undefined,
  identities: PersistentIdentities): SlotCreationReadPlan | undefined {
  const { sessionPath, fileIdentity, persistentFileIdentity } = slot;
  if (!sessionPath || slot.state === 'unknown') return undefined;
  if (!fileIdentity && !persistentFileIdentity) {
    // 尚未落盘只接受监督器持有的当前运行代原生头时间。
    if (pending === undefined) return undefined;
    const isCurrent = () => isUnwrittenSessionPath(sessionPath, sessionsRoot);
    return isCurrent() ? { milliseconds: pending, isCurrent } : undefined;
  }
  const file = readRegisteredSessionFile(slot, sessionsRoot, identities);
  return file && { file, sessionId: slot.session_id };
}

/** 仅读已登记原件的第一行，不用文件时间代替原生头。 */
export async function readSlotCreationTime(plan: SlotCreationReadPlan, canRead: () => boolean): Promise<SlotCreationTime | undefined> {
  const isCurrent = 'file' in plan ? plan.file.isCurrent : plan.isCurrent;
  if (!canRead() || !isCurrent()) return undefined;
  if (!('file' in plan)) return plan;
  const { file, sessionId } = plan;
  try {
    const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!canRead() || !file.matches(opened) || !isCurrent()) return undefined;
      const line = await firstLineAsync(handle, opened.size, canRead);
      if (!line || !canRead() || !isCurrent()) return undefined;
      const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
      if (header?.type !== 'session' || header.id !== sessionId) return undefined;
      const milliseconds = parseSessionCreatedAt(header.timestamp);
      return milliseconds === undefined ? undefined : { milliseconds, isCurrent };
    } finally { await handle.close(); }
  } catch { return undefined; }
}
