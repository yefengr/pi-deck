import { createContext, useContext } from "react";

export type ReaderPresence = boolean | "closing";
export const ReaderLayoutContext = createContext<{ target: HTMLDivElement | null; split: boolean; setActive: (active: ReaderPresence) => void } | null>(null);

/** 分屏入口控制工作区里的一个区域，不应向读屏软件宣称会弹出对话框。 */
export function useReaderTrigger() {
  return useContext(ReaderLayoutContext)?.split ? { "aria-controls": "pwa-reader-dock" } : { "aria-haspopup": "dialog" as const };
}
