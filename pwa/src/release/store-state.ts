import type { Selection } from "./store-record";

const STATE = Symbol.for("pi-air.release.selection.state");

export type SelectionLease = { selection: Selection; release(): Promise<void> };
export type PageSelectionState = { lease?: SelectionLease; holding?: Promise<void>; switching: boolean; epoch: number };

export function pageState(name: string): PageSelectionState {
  // 选择器和产品是独立 bundle；document.open 清空监听器，但保留此 Window。
  const host = globalThis as typeof globalThis & { [STATE]?: Map<string, PageSelectionState> };
  const states = host[STATE] ??= new Map();
  let state = states.get(name);
  if (!state) states.set(name, state = { switching: false, epoch: 0 });
  return state;
}
