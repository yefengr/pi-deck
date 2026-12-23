import { liveQuery } from "dexie";
import { useEffect, useMemo, useState } from "react";
import { getPwaDatabase } from "./db";
import { makeTimelineScopeId, timelineSessionDetails, type TimelineScope, type TimelineSessionDetails } from "./timeline-store";

type SessionIdentity = Pick<TimelineScope, "deviceId" | "endpointId" | "sessionId">;

/** 直接观察当前会话记录，正文尚未缓存时也可读取最近确认信息。 */
export function useSavedSessionStatus(scope: SessionIdentity | null): TimelineSessionDetails | undefined {
  const id = scope ? makeTimelineScopeId(scope) : null;
  const key = useMemo(() => ({ id }), [id]);
  const [result, setResult] = useState<{ key: typeof key; details: TimelineSessionDetails | undefined }>();
  useEffect(() => {
    if (!key.id) return;
    const id = key.id;
    const subscription = liveQuery(async () => {
      const record = await getPwaDatabase().sessions.get(id);
      return record && timelineSessionDetails(record);
    }).subscribe({
      next: details => setResult({ key, details }),
      error: () => setResult({ key, details: undefined }),
    });
    return () => subscription.unsubscribe();
  }, [key]);
  return result?.key === key ? result.details : undefined;
}
