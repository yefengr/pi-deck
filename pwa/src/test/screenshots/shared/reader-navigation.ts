import { cwdName } from "@/components/pwa/workspace-view";
import type { PwaDeviceRecord, PwaEndpointRecord } from "@/lib/pwa/db";
import type { TimelineSessionSummary } from "@/lib/pwa/timeline-store";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";

/** 阅读器截图只需两台电脑的导航元数据，不创建配对、身份或数据库记录。 */
export const readerDevices: PwaDeviceRecord[] = [
  { id: "reader-computer", deviceId: "reader-computer", relayUrl: "https://relay.invalid", pairedAt: "2026-01-01T00:00:00Z", hostname: "演示电脑", nickname: "工作电脑" },
  { id: "reader-offline", deviceId: "reader-offline", relayUrl: "https://relay.invalid", pairedAt: "2026-01-01T00:00:00Z", hostname: "另一台演示电脑", nickname: "离线电脑" },
];
const [computer, offlineComputer] = readerDevices;
export const readerEndpoints: PwaEndpointRecord[] = [
  { id: "reader-live", deviceId: computer.id, endpointId: "reader-live", runtimeInstanceId: "reader-runtime", name: "工作区导航验收", cwd: "/workspace/pi-deck", working: false, online: true, updatedAt: 1 },
  { id: "reader-idle", deviceId: computer.id, endpointId: "reader-idle", runtimeInstanceId: "reader-other-runtime", name: "另一段已完成的会话", cwd: "/workspace/pi-deck/pwa", working: false, online: true, updatedAt: 1 },
  { id: "reader-quiet", deviceId: computer.id, endpointId: "reader-quiet", runtimeInstanceId: "reader-quiet-runtime", name: "普通空闲会话", cwd: "/workspace/pi-deck/docs", working: false, online: true, updatedAt: 2 },
];
const yesterday = Date.now() - 24 * 60 * 60 * 1000;
export const readerHistory: TimelineSessionSummary[] = [
  { id: "reader-history", deviceId: computer.id, endpointId: readerEndpoints[0].id, sessionId: "reader-saved", leafId: "saved-leaf", startedAt: yesterday, updatedAt: yesterday, eventCount: 6, preview: "只读历史示例", name: "已保存的界面检查", model: "演示模型", thinking: "medium" },
  { id: "reader-offline-history", deviceId: offlineComputer.id, endpointId: "reader-offline-pi", sessionId: "reader-offline-saved", leafId: "offline-leaf", startedAt: yesterday, updatedAt: yesterday, eventCount: 4, preview: "离线电脑上的历史", name: "离线电脑的已保存会话", model: "演示模型", thinking: "medium" },
];
export const readerSessions: UnifiedSession[] = [
  ...readerEndpoints.map<UnifiedSession>(({ id, deviceId, endpointId, name, cwd }) => ({
    key: id, deviceId, endpointId, title: name ?? id, projectName: cwdName(cwd) ?? undefined,
    liveness: "online", working: false, completedUnseen: id === readerEndpoints[1].id,
    canResume: false, liveReady: false, hasLocalHistory: false,
  })),
  ...readerHistory.map<UnifiedSession>((history) => ({
    key: history.id, title: history.name ?? history.preview, deviceId: history.deviceId, history,
    liveness: history.deviceId === computer.id ? "history_only" : "device_offline",
    working: false, completedUnseen: false, canResume: false, liveReady: false, hasLocalHistory: true,
  })),
];
