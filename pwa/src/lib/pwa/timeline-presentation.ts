import type { FileReference } from "@pi-deck/protocol/session";
import type { TimelineEvent, TimelinePartial } from "@/lib/pi-deck/protocol-v2/schema";
import type { TimelineViewItem } from "./timeline-runtime";
import { partialMessageIdentity } from "./timeline-identity";
import { entersTimeline } from "./queued-message-display";

type Grouped = { session_id: string; leaf_id: string | null; group_id: string };
export type TimelineToolValue = Extract<TimelineEvent, { kind: "tool" }> | Extract<TimelinePartial, { kind: "tool" }>;
export type ToolEntry = { kind: "tool"; key: string; value: TimelineToolValue; seq?: number };
export type ThinkingEntry = { kind: "thinking"; key: string; groupId: string; text: string; streaming: boolean; seq?: number; thinkingTextEpoch?: object };
export type TextEntry = { kind: "text"; key: string; groupId: string; text: string; streaming: boolean; interrupted: boolean; seq?: number; timestamp?: number; fileOrigin?: Omit<FileReference, "offset"> };
export type RecordEntry = { kind: "record"; key: string; item: TimelineViewItem; seq?: number; userMessageIn?: boolean };
export type PresentationEntry = ToolEntry | ThinkingEntry | TextEntry | RecordEntry;
export type PresentationSnapshot = { items: readonly TimelineViewItem[]; entries: PresentationEntry[] };

function timelineGroupKey(value: Grouped): string {
  // leaf 是提交游标而非展示身份；正常推进不能重建尚在收尾的消息块。
  return JSON.stringify([value.session_id, value.group_id]);
}

// leaf 随普通消息提交推进；工具身份与正式结果匹配规则一致，只由会话、轮次和调用 ID 决定。
export function timelineToolKey(value: Pick<TimelineToolValue, "session_id" | "group_id" | "tool_call_id"> & { tool_ref?: { call_entry_id: string } }): string {
  return JSON.stringify([value.session_id, value.group_id, value.tool_call_id, ...(value.tool_ref ? [value.tool_ref.call_entry_id] : [])]);
}

function blockKey(groupKey: string, messageId: string, type: "text" | "thinking", index: number): string {
  return JSON.stringify([groupKey, messageId, type, index]);
}

// 普通提交会推进 leaf；空历史痕迹按会话与轮次定位，补齐更早消息也不改变 key。
function emptyThinkingKey(value: Grouped): string {
  return JSON.stringify(["thinking-trace", value.session_id, value.group_id]);
}

function assistantEntries(item: Exclude<TimelineViewItem, { kind: "pending" }>): PresentationEntry[] {
  const value = item.kind === "event" ? item.event : item.partial;
  if (value.kind !== "assistant" && value.kind !== "thinking") return [];
  const groupKey = timelineGroupKey(value);
  const streaming = item.kind === "partial";
  const identity = item.kind === "partial" ? partialMessageIdentity(item.partial) : null;
  const sourceId = "event_id" in value ? value.event_id : identity?.messageId ?? value.partial_id;
  const seq = item.kind === "event" ? item.event.event_seq : undefined;
  const startIndex = identity?.contentIndex ?? 0;
  const blocks = value.blocks ?? [{ type: value.kind === "thinking" ? "thinking" as const : "text" as const, text: "delta" in value ? value.delta ?? "" : "" }];
  return blocks.flatMap((block, index): PresentationEntry[] => {
    if (block.type !== "thinking" && !block.text.trim()) return [];
    const key = !streaming && block.type === "thinking" && !block.text.trim()
      ? emptyThinkingKey(value) : blockKey(groupKey, sourceId, block.type, startIndex + index);
    if (block.type === "thinking") return [{ kind: "thinking", key, groupId: value.group_id, text: block.text, streaming, ...(seq === undefined ? {} : { seq }),
      ...(item.kind === "partial" && item.thinkingTextEpoch !== undefined ? { thinkingTextEpoch: item.thinkingTextEpoch } : {}),
    }];
    return [{ kind: "text", key, groupId: value.group_id, text: block.text, streaming, ...(seq === undefined ? {} : { seq }),
      interrupted: "event_id" in value && value.status === "interrupted",
      ...("event_id" in value && value.kind === "assistant" && value.blocks ? { fileOrigin: { event_id: sourceId, block_index: index } } : {}),
      ...("timestamp" in value ? { timestamp: value.timestamp } : {}),
    }];
  });
}

function flatten(items: readonly TimelineViewItem[], emptyThinkingKeys = new Set<string>()): PresentationEntry[] {
  const entries = items.flatMap((item): PresentationEntry[] => {
    if (item.kind === "pending") return [{ kind: "record", key: `pending:${item.id}`, item }];
    const value = item.kind === "event" ? item.event : item.partial;
    const seq = item.kind === "event" ? item.event.event_seq : undefined;
    if (value.kind === "tool") return [{ kind: "tool", key: timelineToolKey(value), value, ...(seq === undefined ? {} : { seq }) }];
    if (value.kind === "assistant" || value.kind === "thinking") return assistantEntries(item);
    return [{ kind: "record", key: item.kind === "event" ? item.event.event_id : item.partial.partial_id, item, ...(seq === undefined ? {} : { seq }) }];
  });
  return entries.filter(entry => {
    if (entry.kind !== "thinking" || entry.streaming || entry.text.trim()) return true;
    if (emptyThinkingKeys.has(entry.key)) return false;
    emptyThinkingKeys.add(entry.key);
    return true;
  });
}

/** 已出现的条目不因工具结果的完成时间改变位置；新历史和正文按其相邻已知条目插入。 */
function reconcileOrder(entries: PresentationEntry[], previous: readonly PresentationEntry[]): PresentationEntry[] {
  const current = new Map(entries.map(entry => [entry.key, entry]));
  const retained = previous.filter(entry => current.has(entry.key));
  const known = new Set(retained.map(entry => entry.key));
  if (known.size === 0) return entries;
  const additions = new Map<string | null, PresentationEntry[]>();
  const positions = new Map(retained.map((entry, index) => [entry.key, index]));
  let anchor: string | null = null;
  let furthestPosition = -1;
  for (const entry of entries) {
    const position = positions.get(entry.key);
    if (position !== undefined) {
      // 并行工具完成后源顺序可能不同；后续新消息须位于所有已观察前驱之后。
      if (position > furthestPosition) { anchor = entry.key; furthestPosition = position; }
      continue;
    }
    const bucket = additions.get(anchor) ?? [];
    bucket.push(entry);
    additions.set(anchor, bucket);
  }
  return [...(additions.get(null) ?? []), ...retained.flatMap(entry => [current.get(entry.key)!, ...(additions.get(entry.key) ?? [])])];
}

/** 条目所属的一轮（group_id）；待发送的用户消息不属于任何已知轮次。 */
export function entryGroupId(entry: PresentationEntry): string | undefined {
  if (entry.kind === "tool") return entry.value.group_id;
  if (entry.kind === "text" || entry.kind === "thinking") return entry.groupId;
  const item = entry.item;
  if (item.kind === "event") return item.event.group_id;
  if (item.kind === "partial") return item.partial.group_id;
  return undefined;
}

/** 是否为 Pi 的输出（正文、思考、工具或模型错误），用于判断一轮是否已有回复。 */
export function isPiOutputEntry(entry: PresentationEntry): boolean {
  if (entry.kind !== "record") return true;
  const item = entry.item;
  return item.kind === "partial" || (item.kind === "event" && item.event.kind !== "user");
}

/** 按同一去重投影划分缺口后的区域，再取该区域在最终展示顺序中的第一条可见条目。 */
export function projectTimelineGaps(items: readonly TimelineViewItem[], gapBefore: ReadonlySet<string>, entries: readonly PresentationEntry[] = flatten(items)): { keys: Set<string>; processBreakKeys: Set<string>; atEnd: boolean } {
  const keys = new Set<string>();
  const processBreakKeys = new Set<string>();
  if (gapBefore.size === 0) return { keys, processBreakKeys, atEnd: false };
  const emptyThinkingKeys = new Set<string>();
  const regions = new Map<string, number>();
  let region = -1;
  for (const item of items) {
    if (item.kind === "event" && gapBefore.has(item.event.event_id)) region += 1;
    // 所有源条目共用去重状态，重复空痕迹不能把后来的缺口挂回旧位置。
    const projected = flatten([item], emptyThinkingKeys);
    for (const entry of projected) regions.set(entry.key, region);
  }
  const anchored = new Set<number>();
  for (const [index, entry] of entries.entries()) {
    const candidate = regions.get(entry.key);
    const previous = entries[index - 1];
    // 提示跟随缺口后区域的首项；过程断组另按源区域判断，不增加提示或移动已观察条目。
    const process = entry.kind === "tool" || entry.kind === "thinking";
    const previousProcess = previous?.kind === "tool" || previous?.kind === "thinking";
    if (process && previousProcess && regions.get(previous.key) !== candidate) processBreakKeys.add(entry.key);
    if (candidate === undefined || candidate < 0 || anchored.has(candidate)
      || (entry.kind === "record" && entry.item.kind === "event" && entry.item.event.kind === "run_end")) continue;
    keys.add(entry.key);
    anchored.add(candidate);
  }
  return { keys, processBreakKeys, atEnd: region >= 0 && !anchored.has(region) };
}

/** 内容与全部展示字段一致时沿用上一份条目，浅比较的子组件才能跳过重渲染。 */
function sameEntry(previous: PresentationEntry, next: PresentationEntry): boolean {
  if (previous.kind !== next.kind || previous.key !== next.key || previous.seq !== next.seq) return false;
  switch (next.kind) {
    case "text":
      return previous.kind === "text" && previous.text === next.text && previous.streaming === next.streaming
        && previous.interrupted === next.interrupted && previous.groupId === next.groupId && previous.timestamp === next.timestamp
        && previous.fileOrigin?.event_id === next.fileOrigin?.event_id && previous.fileOrigin?.block_index === next.fileOrigin?.block_index;
    case "thinking":
      return previous.kind === "thinking" && previous.text === next.text && previous.streaming === next.streaming
        && previous.groupId === next.groupId && previous.thinkingTextEpoch === next.thinkingTextEpoch;
    case "tool":
      return previous.kind === "tool" && previous.value === next.value;
    case "record":
      return previous.kind === "record" && previous.userMessageIn === next.userMessageIn && (previous.item === next.item
        || previous.item.kind === "event" && next.item.kind === "event" && previous.item.event === next.item.event);
  }
}

/** 只复用展示条目对象，不重写 runtime、顺序或任何数据。 */
function reuseEntries(entries: PresentationEntry[], previous: readonly PresentationEntry[]): PresentationEntry[] {
  if (previous.length === 0) return entries;
  const known = new Map(previous.map(entry => [entry.key, entry]));
  return entries.map(entry => {
    const previousEntry = known.get(entry.key);
    return previousEntry !== undefined && sameEntry(previousEntry, entry) ? previousEntry : entry;
  });
}

/** 仅按真实消息 ID 承接本端 pending；不以正文、时间或到达顺序猜测消息身份。 */
function reconcileUserRecords(entries: PresentationEntry[], previous: PresentationSnapshot | undefined): PresentationEntry[] {
  const records = previous?.entries.filter((entry): entry is RecordEntry => entry.kind === "record") ?? [];
  const known = new Map(records.map(entry => [entry.key, entry]));
  const messages = new Map<string, RecordEntry>();
  for (const entry of records) {
    const item = entry.item;
    if (item.kind === "pending" && item.messageId) messages.set(item.messageId, entry);
    if (item.kind === "event" && item.event.kind === "user") messages.set(item.event.message_id, entry);
  }
  return entries.map(entry => {
    if (entry.kind !== "record") return entry;
    const item = entry.item;
    const retained = item.kind === "event" && item.event.kind === "user" ? messages.get(item.event.message_id) : known.get(entry.key);
    // 新发送或刚出队的本端消息首次进入对话区时播放进入动画；初次投影与已出现过的行不重播。
    const userMessageIn = retained?.userMessageIn ?? (previous !== undefined && item.kind === "pending" && entersTimeline(item) && !known.has(entry.key));
    return { ...entry, key: retained?.key ?? entry.key, ...(userMessageIn ? { userMessageIn: true } : {}) };
  });
}

export function projectTimeline(items: readonly TimelineViewItem[], previous?: PresentationSnapshot): PresentationSnapshot {
  const previousEntries = previous?.entries ?? [];
  const entries = reconcileUserRecords(flatten(items), previous);
  return { items, entries: reuseEntries(reconcileOrder(entries, previousEntries), previousEntries) };
}
