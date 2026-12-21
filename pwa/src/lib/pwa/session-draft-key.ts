/** 与旧停止稿同键；正式会话草稿不随 Worker 运行代变化。 */
export function sessionDraftKey(deviceId: string, endpointId: string, sessionId: string): string {
  return JSON.stringify([deviceId, "resume", endpointId, sessionId]);
}

type SessionDraftAddress = { deviceId: string; endpointId: string; sessionId: string | null; legacy: boolean };

/** 正式稿、旧实时稿和握手前暂存都保护对应历史；新建稿不是现存会话。 */
export function parseSessionDraftKey(key: string): SessionDraftAddress | null {
  try {
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length !== 4) return null;
    const [deviceId, kind, slot, sessionId] = parts;
    if (typeof deviceId !== "string" || !deviceId || typeof kind !== "string" || !kind ||
        typeof slot !== "string" || !slot || kind === "new-worktree" ||
        (sessionId !== null && (typeof sessionId !== "string" || !sessionId))) return null;
    if (kind === "resume") return sessionId === null ? null : { deviceId, endpointId: slot, sessionId, legacy: false };
    return { deviceId, endpointId: kind, sessionId, legacy: sessionId !== null };
  } catch { return null; }
}
