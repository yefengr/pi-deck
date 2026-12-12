import { useLocalStorage } from "@mantine/hooks";
import { useCallback, useEffect, useRef, useState } from "react";
import { resolveNewSessionTarget, type NewSessionDevice, type NewSessionTarget } from "./new-session-workspace";

const FILTER_STORAGE = "pi-deck-workspace-computer-filter";
const PROJECT_STORAGE = "pi-deck-workspace-project";

/** 筛选只改变导航。只有明确进入「新会话」时，才把本次筛选用作目标。 */
export function useWorkspaceComputers(devices: readonly NewSessionDevice[], ready: boolean) {
  const [filterId, setFilterId, clearFilter] = useLocalStorage<string | null>({ key: FILTER_STORAGE, defaultValue: null });
  const filtered = devices.find(({ device }) => device.deviceId === filterId);
  useEffect(() => {
    // 等本地配对列表读完再清理失效筛选；断线或没有会话都不等于取消配对。
    if (ready && filterId !== null && !filtered) clearFilter();
  }, [ready, filterId, filtered, clearFilter]);

  const [preference, setPreference] = useLocalStorage<NewSessionTarget | null>({ key: PROJECT_STORAGE, defaultValue: null });
  const [needsComputerChoice, setNeedsComputerChoice] = useState(false);
  const rememberedProjects = useRef(new Map<string, string>());
  const preferred = resolveNewSessionTarget(preference, devices);
  const target = needsComputerChoice ? null : preferred;
  useEffect(() => {
    if (preference === null && target) setPreference(target);
  }, [preference, setPreference, target]);

  const setTarget = useCallback((next: NewSessionTarget) => {
    setNeedsComputerChoice(false);
    setPreference(next);
  }, [setPreference]);
  const selectTarget = (next: NewSessionTarget) => {
    if (preferred?.projectId) rememberedProjects.current.set(preferred.deviceId, preferred.projectId);
    const remembered = preferred?.deviceId !== next.deviceId ? rememberedProjects.current.get(next.deviceId) : undefined;
    const projectId = remembered && devices.find(({ device }) => device.deviceId === next.deviceId)?.projects.some((entry) => entry.project_id === remembered)
      ? remembered : next.projectId;
    if (projectId) rememberedProjects.current.set(next.deviceId, projectId);
    setTarget({ deviceId: next.deviceId, projectId });
  };
  const prepareNewSession = () => {
    // 离线时既不沿用上次的其他电脑，也不覆盖已记住的项目。用户仍可在托盘中另选。
    if (!filtered?.online || filtered.device.deviceId === preferred?.deviceId) {
      setNeedsComputerChoice(filtered?.online === false);
      return;
    }
    selectTarget({ deviceId: filtered.device.deviceId, projectId: filtered.projects[0]?.project_id ?? null });
  };
  return {
    computerFilter: { deviceId: filtered?.device.deviceId ?? null, onChange: setFilterId }, clearFilter,
    target, needsComputerChoice, prepareNewSession, selectTarget, setPairedTarget: setTarget,
  };
}
