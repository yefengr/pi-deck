import type { DBCoreTransaction, Dexie } from "dexie";
import { decodeSetting, sameSelection, selectionChanged, SELECTION_KEY } from "./store-record";
import { pageState } from "./store-state";

/** 在产品数据库的构造函数安装。此对象固定属于构造时的页面选择。 */
export function installSelectionGuard(db: Dexie): void {
  const state = pageState(db.name);
  const expected = state.lease?.selection ?? "legacy";
  const active = () => !state.switching && sameSelection(expected, state.lease?.selection ?? "legacy");
  db.use({
    stack: "dbcore",
    name: "Pi Air release selection",
    create(core) {
      const scopes = new WeakMap<DBCoreTransaction, { epoch: number; checked?: Promise<void> }>();
      return {
        transaction(stores, mode, options) {
          if (mode !== "readwrite") return core.transaction(stores, mode, options);
          if (!active()) throw selectionChanged();
          // 与清理事务交叠同一个表，校验和实际业务写入不能被切换分隔。
          const tx = core.transaction(stores.includes("settings") ? stores : [...stores, "settings"], mode, options);
          scopes.set(tx, { epoch: state.epoch });
          return tx;
        },
        table(name) {
          const table = core.table(name);
          return {
            ...table,
            mutate(request) {
              const tx = request.trans;
              // 保留普通入口原有的 Dexie 迁移；受管选择器的探测不会发起版本升级。
              if (expected === "legacy" && active() && (tx as IDBTransaction).mode === "versionchange") return table.mutate(request);
              const scope = scopes.get(tx);
              function assertActive() {
                if (!scope || state.epoch !== scope.epoch || !active()) throw selectionChanged();
              }
              const abort = (error: unknown): never => {
                try { tx.abort(); } catch { /* 原生事务可能已结束。 */ }
                throw error;
              };
              try {
                assertActive();
                const verified = scope!;
                verified.checked ??= core.table("settings").get({ trans: tx, key: SELECTION_KEY }).then(row => {
                  if (!sameSelection(decodeSetting(row), expected)) throw selectionChanged();
                });
                return verified.checked.then(() => {
                  try { assertActive(); } catch (error) { abort(error); }
                  return table.mutate(request);
                }, abort);
              } catch (error) { return abort(error); }
            },
          };
        },
      };
    },
  });
}
