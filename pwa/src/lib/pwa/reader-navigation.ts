// 仅登记本窗口已经 push 且仍由打开的浮层持有的记录，不能根据继承的 state 字段猜深度。
const layers = new Set<() => void>();

export function holdReaderEntry(release: () => void) {
  layers.add(release);
  return () => { layers.delete(release); };
}

/** 通知点击是一次导航。先交出各层的后退权，再连同设置页一次退回工作区。 */
export function takeReaderEntries() {
  const depth = layers.size;
  for (const release of layers) release();
  layers.clear();
  return depth;
}
