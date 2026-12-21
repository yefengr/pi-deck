import type { ProjectSummary } from "@pi-deck/protocol/control";
import { cwdName } from "@/components/pwa/workspace-view";
import type { NewSessionDevice } from "@/components/pwa/new-session-workspace";
import type { PwaDeviceRecord, PwaEndpointRecord } from "@/lib/pwa/db";
import type { TimelineSessionSummary } from "@/lib/pwa/timeline-store";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";

/** 只为真实导航组件提供内存元数据，不创建配对、身份或数据库记录。 */
export const GALLERY_DEVICES: PwaDeviceRecord[] = [
  { id: "gallery-computer", deviceId: "gallery-computer", relayUrl: "https://relay.invalid", pairedAt: "2026-01-01T00:00:00Z", hostname: "演示电脑", nickname: "工作电脑" },
  { id: "gallery-offline", deviceId: "gallery-offline", relayUrl: "https://relay.invalid", pairedAt: "2026-01-01T00:00:00Z", hostname: "另一台演示电脑", nickname: "离线电脑" },
];
export const GALLERY_ENDPOINTS: PwaEndpointRecord[] = [
  { id: "gallery-live", deviceId: "gallery-computer", endpointId: "gallery-live", runtimeInstanceId: "gallery-runtime", name: "阅读与对话布局", cwd: "/workspace/pi-deck", working: true, online: true, updatedAt: 1 },
  { id: "gallery-idle", deviceId: "gallery-computer", endpointId: "gallery-idle", runtimeInstanceId: "gallery-other-runtime", name: "另一段已完成的会话", cwd: "/workspace/pi-deck/pwa", working: false, online: true, updatedAt: 1 },
  { id: "gallery-quiet", deviceId: "gallery-computer", endpointId: "gallery-quiet", runtimeInstanceId: "gallery-quiet-runtime", name: "普通空闲会话", cwd: "/workspace/pi-deck/docs", working: false, online: true, updatedAt: 2 },
];
export const GALLERY_PROJECTS: ProjectSummary[] = [
  { project_id: "e748376c-ca0d-4f27-8509-34fc856834b0", name: "Pi Deck" },
  { project_id: "e748376c-ca0d-4f27-8509-34fc856834b1", name: "设计文档" },
];
const DAY_MS = 24 * 60 * 60 * 1000;
const GALLERY_HISTORY_AT = Date.now() - DAY_MS;
export const GALLERY_HISTORY: TimelineSessionSummary[] = [
  { id: "gallery-history", deviceId: "gallery-computer", endpointId: "gallery-live", sessionId: "gallery-saved", leafId: "saved-leaf", startedAt: GALLERY_HISTORY_AT, updatedAt: GALLERY_HISTORY_AT, eventCount: 6, preview: "只读历史示例", name: "已保存的界面检查", model: "演示模型", thinking: "medium" },
  { id: "gallery-offline-history", deviceId: "gallery-offline", endpointId: "gallery-offline-pi", sessionId: "gallery-offline-saved", leafId: "offline-leaf", startedAt: GALLERY_HISTORY_AT, updatedAt: GALLERY_HISTORY_AT, eventCount: 4, preview: "离线电脑上的历史", name: "离线电脑的已保存会话", model: "演示模型", thinking: "medium" },
];

export function gallerySessionTargets(devices: readonly PwaDeviceRecord[]): NewSessionDevice[] {
  return devices.map((device) => ({ device, online: device.id === GALLERY_DEVICES[0].id, projects: GALLERY_PROJECTS, loading: false, more: false }));
}

export function gallerySessions(devices: readonly PwaDeviceRecord[], endpoints: readonly PwaEndpointRecord[]): UnifiedSession[] {
  const paired = new Set(devices.map(({ deviceId }) => deviceId));
  return [
    ...endpoints.filter(({ deviceId }) => paired.has(deviceId)).map<UnifiedSession>(({ id, deviceId, endpointId, name, cwd, working }) => ({
      key: id, deviceId, endpointId, title: name ?? id, projectName: cwdName(cwd) ?? undefined,
      liveness: "online", working: working === true, completedUnseen: id === GALLERY_ENDPOINTS[1].id,
      canResume: false, liveReady: false, hasLocalHistory: false,
    })),
    ...GALLERY_HISTORY.filter(({ deviceId }) => paired.has(deviceId)).map<UnifiedSession>((history) => ({
      key: history.id, title: history.name ?? history.preview, deviceId: history.deviceId, history,
      liveness: endpoints.some(({ deviceId }) => deviceId === history.deviceId) ? "history_only" : "device_offline",
      working: false, completedUnseen: false, canResume: false, liveReady: false, hasLocalHistory: true,
    })),
  ];
}
