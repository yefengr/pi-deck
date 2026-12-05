import type { ProjectSummary, SlotSummary } from "@pi-deck/protocol/control";
import type { Endpoint } from "@pi-deck/protocol/outer";
import type { SequencedTimelineEvent } from "@pi-deck/protocol/session";
import { DEMO_BASE_MS } from "./demo-data.ts";

export const RECORDING_SCENARIOS = ["01-onboarding", "02-workspace", "03-conversation", "04-readers-settings"] as const;
export type RecordingScenario = (typeof RECORDING_SCENARIOS)[number];
const DEFAULT_SCENARIO = "04-readers-settings";
let scenario: RecordingScenario = DEFAULT_SCENARIO;

export function configureRecordingScenario(search: string): RecordingScenario {
  const requested = new URLSearchParams(search).get("recording") ?? DEFAULT_SCENARIO;
  const selected = RECORDING_SCENARIOS.find((item) => item === requested);
  if (!selected) throw new Error(`未知录屏场景：${requested}`);
  scenario = selected;
  return scenario;
}

/** 初始化时固定；真实设置路由改变 URL 后，重连仍沿用同一份演示数据。 */
export function getRecordingScenario(): RecordingScenario { return scenario; }

// 仅供内存 Relay 演示同一个页面的输错与重试，不接真实配对服务。
export const RECORDING_PAIR_CODE = "K7MP4Q2D";
export const RECORDING_BAD_PAIR_CODE = "D2Q4PM7K";

export const COMPANION_COMPUTER = "设计电脑";
export const COMPANION_PROJECT_NAME = "交互回归";
export const COMPANION_TITLE = "复查跨电脑协作";
export const COMPANION_REPLY = "设计电脑上的会话已经同步。";
export const COMPANION_DEVICE_ID = "CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg=";
export const COMPANION_CONTROL_ID = "6eab080d-38b5-4528-aa02-4851e48e3001";
export const COMPANION_SESSION_ID = "6eab080d-38b5-4528-aa02-4851e48e3002";
export const COMPANION_LEAF_ID = "companion-leaf";
export const COMPANION_PROJECT: ProjectSummary = { project_id: "6eab080d-38b5-4528-aa02-4851e48e3003", name: COMPANION_PROJECT_NAME };
export const COMPANION_ENDPOINT: Endpoint = { endpoint_id: "6eab080d-38b5-4528-aa02-4851e48e3004",
  runtime_instance_id: "6eab080d-38b5-4528-aa02-4851e48e3005", metadata: { name: COMPANION_TITLE, working: false } };
export const COMPANION_SLOT: SlotSummary = { slot_id: COMPANION_ENDPOINT.endpoint_id, project_id: COMPANION_PROJECT.project_id,
  session_id: COMPANION_SESSION_ID, runtime_instance_id: COMPANION_ENDPOINT.runtime_instance_id, state: "ready" };

const companionTurn = { group_id: "companion-turn", session_id: COMPANION_SESSION_ID, leaf_id: COMPANION_LEAF_ID };
export const COMPANION_TIMELINE: readonly SequencedTimelineEvent[] = [
  { ...companionTurn, event_id: "companion-reply", event_seq: 1, timestamp: DEMO_BASE_MS - 2_000, kind: "assistant", status: "complete",
    blocks: [{ type: "text", text: COMPANION_REPLY }] },
  { ...companionTurn, event_id: "companion-end", event_seq: 2, timestamp: DEMO_BASE_MS - 1_000, kind: "run_end", status: "complete" },
];
