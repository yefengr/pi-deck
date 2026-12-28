import { readLocalSelection } from "./store-database";
import { sameSelection, selectionChanged, type Selection } from "./store-record";
import type { PageSelectionState, SelectionLease } from "./store-state";

const REACQUIRE_TIMEOUT_MS = 10_000;

export function selectionLockName(name: string): string {
  return `pi-air:release-selection:${name}`;
}

export function switchBusy(): Error {
  return new Error("请关闭其他 Pi Air 页面后重试切换。");
}

export function selectionLockManager(): LockManager {
  if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function") {
    throw new Error("浏览器无法协调多个应用窗口。");
  }
  return navigator.locks;
}

export async function acquireSelectionLease(manager: LockManager, name: string, selection: Selection, restore = false): Promise<SelectionLease> {
  const acquired = Promise.withResolvers<SelectionLease>();
  const lifetime = Promise.withResolvers<void>();
  // 失败恢复时，另一页可能刚接到独占权。只短暂等共享锁，拿到后仍核对旧选择。
  const controller = new AbortController();
  const timeout = restore ? setTimeout(() => controller.abort(), REACQUIRE_TIMEOUT_MS) : undefined;
  const options: LockOptions = restore ? { mode: "shared", signal: controller.signal } : { mode: "shared", ifAvailable: true };
  try {
    const request = manager.request(selectionLockName(name), options, async lock => {
      if (!lock) throw switchBusy();
      clearTimeout(timeout);
      if (!sameSelection(await readLocalSelection(name, true), selection)) throw selectionChanged();
      acquired.resolve({ selection, release: async () => { lifetime.resolve(); await request; } });
      // 锁跟随页面生命周期，不能用 visibilitychange 释放后台仍在干活的页面。
      return lifetime.promise;
    });
    void request.catch(acquired.reject);
    return await acquired.promise;
  } finally { clearTimeout(timeout); }
}

export async function releaseSelectionLease(state: PageSelectionState): Promise<void> {
  const previous = state.lease;
  state.lease = undefined;
  await previous?.release();
}
