import Dexie from "dexie";
import { getPwaDatabase } from "@/lib/pwa/db";

/** 仅延后录到首个加载画面为止，释放后仍由 PwaApp 完成真实数据库开启与身份初始化。 */
export function holdRecordingStartup(): () => void {
  const db = getPwaDatabase();
  const open = db.open;
  const { promise, resolve } = Promise.withResolvers<void>();
  const delayedOpen = () => Dexie.Promise.resolve(promise).then(() => open.call(db));
  db.open = delayedOpen;
  return () => {
    if (db.open !== delayedOpen) return;
    db.open = open;
    resolve();
  };
}
