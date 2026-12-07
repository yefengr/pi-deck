import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { ATTACHMENT_METADATA_TYPE, ATTACHMENT_MESSAGE_TYPE, PUBLISHED_FILE_TYPE, TimelineEventSchema, type TimelineEvent } from "@pi-deck/protocol/session";
import { jsonValue } from "./tool_lifecycle.js";
import type { ConfirmedPublication } from "../files/publications.js";

type SessionEntry = ReturnType<SessionManager["getBranch"]>[number];

/** 实时和历史都只投影原生结构条目与 Deck 自己的 custom，不暴露扩展私有记录。 */
export function systemTimelineEvent(entry: SessionEntry, manager: SessionManager, timestamp: number, publication?: ConfirmedPublication): TimelineEvent | null {
  const base = {
    event_id: entry.id,
    session_id: manager.getSessionId(),
    leaf_id: manager.getLeafId() ?? null,
    timestamp,
    truncated: false,
  };
  let candidate: unknown;
  if (entry.type === "compaction") {
    candidate = {
      ...base, kind: "compaction",
      payload: {
        summary: entry.summary,
        first_kept_entry_id: entry.firstKeptEntryId,
        tokens_before: entry.tokensBefore,
        from_hook: entry.fromHook ?? false,
        ...(entry.details === undefined ? {} : { details: jsonValue(entry.details) }),
      },
    };
  } else if (entry.type === "branch_summary") {
    candidate = {
      ...base, kind: "branch_summary",
      payload: {
        summary: entry.summary,
        from_id: entry.fromId,
        from_hook: entry.fromHook ?? false,
        ...(entry.details === undefined ? {} : { details: jsonValue(entry.details) }),
      },
    };
  } else if (entry.type === "custom" && entry.customType === PUBLISHED_FILE_TYPE) {
    if (!publication) return null;
    candidate = {
      ...base, kind: "custom",
      ...(publication.groupId ? { group_id: publication.groupId } : {}),
      payload: { custom_type: PUBLISHED_FILE_TYPE, data: publication.metadata },
    };
  } else if (entry.type === "custom" && (entry.customType === ATTACHMENT_METADATA_TYPE || entry.customType === ATTACHMENT_MESSAGE_TYPE)) {
    candidate = {
      ...base, kind: "custom",
      payload: { custom_type: entry.customType, ...(entry.data === undefined ? {} : { data: jsonValue(entry.data) }) },
    };
  } else { return null; }
  const parsed = TimelineEventSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
