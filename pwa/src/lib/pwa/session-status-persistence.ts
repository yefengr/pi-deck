import type { SessionStatus } from "@pi-deck/protocol/session";
import { getPwaDatabase, makePwaDeviceId } from "./db";
import { currentTimelinePersistenceEpoch, enqueueTimelinePersistence } from "./timeline-persistence";
import type { TimelineRuntime } from "./timeline-runtime";
import { saveTimelineSessionDetails } from "./timeline-store";

/** 前后台共用当前实时写入代次；叶节点推进不改变会话身份。 */
export function sessionStatusPersistence(runtime: TimelineRuntime, isChannelOpen: () => boolean) {
  const scope = runtime.currentScope!;
  const epoch = currentTimelinePersistenceEpoch(runtime);
  const current = () => {
    const active = runtime.currentScope;
    return isChannelOpen() && currentTimelinePersistenceEpoch(runtime) === epoch
      && active?.deviceId === scope.deviceId && active.endpointId === scope.endpointId && active.sessionId === scope.sessionId
      && active.runtimeInstanceId === scope.runtimeInstanceId && active.channelId === scope.channelId;
  };
  return (status: SessionStatus, updatedAt: number) => {
    if (!current()) return;
    const { model, thinking_level, context, usage, branch } = status;
    // 撤配对时设备与摘要在同一事务删除；随后由写队列中的缓存代次检查拦住旧写入。
    void getPwaDatabase().devices.get(makePwaDeviceId(scope.deviceId)).then(paired => {
      if (!paired || !current()) return;
      return enqueueTimelinePersistence(runtime, epoch, () => saveTimelineSessionDetails(scope, {
        model: model?.name, thinking: thinking_level, lastStatus: { context, usage, branch, updatedAt },
      }, current));
    }).catch(() => { /* 缓存失败不改变已确认的在线状态。 */ });
  };
}
