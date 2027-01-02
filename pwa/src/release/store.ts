import { openPwaDatabase } from "../lib/pwa/db";
import { commitLocalSelection, readLocalSelection } from "./store-database";
import { acquireSelectionLease, releaseSelectionLease, selectionLockManager, selectionLockName, switchBusy } from "./store-lock";
import { sameSelection, selectionChanged, validateSelection, type Selection, type StoredSelection } from "./store-record";
import { pageState } from "./store-state";

export type { Selection } from "./store-record";
export { installSelectionGuard } from "./store-guard";

export function createSelectionStore(name: string, openFresh: () => Promise<unknown>) {
  return {
    readSelection(): Promise<StoredSelection> {
      return readLocalSelection(name);
    },
    async holdSelection(value: Selection): Promise<void> {
      const selection = validateSelection(value);
      const state = pageState(name);
      if (state.switching) throw switchBusy();
      if (state.holding) await state.holding;
      if (state.switching) throw switchBusy();
      if (state.lease) {
        if (!sameSelection(state.lease.selection, selection)) throw selectionChanged();
        return;
      }
      const manager = selectionLockManager();
      state.holding = acquireSelectionLease(manager, name, selection).then(lease => { state.lease = lease; });
      try { await state.holding; } finally { state.holding = undefined; }
    },
    async commitSelection(previous: StoredSelection, value: Selection, assertSafe?: () => void): Promise<void> {
      const next = validateSelection(value);
      const expected = typeof previous === "object" && previous !== null ? validateSelection(previous) : previous;
      // 缓存名是每次提交的新代次标识；不能让旧页面误认自己仍是当前选择。
      if (expected && expected !== "legacy" && expected.cacheName === next.cacheName) throw selectionChanged();
      const state = pageState(name);
      if (state.switching || state.holding) throw switchBusy();
      const held = state.lease?.selection;
      if (held && !sameSelection(held, expected)) throw selectionChanged();
      const manager = selectionLockManager();
      state.switching = true;
      state.epoch += 1;
      try {
        await releaseSelectionLease(state);
        await manager.request(selectionLockName(name), { mode: "exclusive", ifAvailable: true }, async lock => {
          if (!lock) throw switchBusy();
          assertSafe?.();
          await commitLocalSelection(name, openFresh, expected, next, assertSafe);
        });
      } catch (error) {
        if (held) {
          // 若别的页面已提交，就不能恢复旧写入；旧产品会继续被代次守卫拒绝。
          state.lease = await acquireSelectionLease(manager, name, held, true).catch(() => undefined);
        }
        throw error;
      } finally {
        state.switching = false;
      }
    },
  };
}

export const { readSelection, holdSelection, commitSelection } = createSelectionStore("pi-air", openPwaDatabase);
