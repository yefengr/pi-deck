/** 输入区浮在消息列表之上（ADR-20261105）：临时面板只覆盖消息，不增加列表留白。 */
export const CHAT_FOOTER_SELECTOR = ".pwa-chat-footer";
export const CHAT_FOOTER_SPACE_PROPERTY = "--pwa-chat-footer-space";
export const COMPOSER_PANEL_SLOT_SELECTOR = ".pwa-composer-panel-slot";
export const OWN_SEND_START_EVENT = "pwa-own-send-start";

/** 输入区与消息列表同属一个工作区列，是列表的兄弟节点。 */
export function chatFooterOf(list: HTMLElement): HTMLElement | null {
  return list.parentElement?.querySelector<HTMLElement>(`:scope > ${CHAT_FOOTER_SELECTOR}`) ?? null;
}

/** 已写入列表的输入区高度；测量自然尾部留白时须扣除，它被输入区盖住，不能用来容纳内容增长。 */
export function chatFooterSpace(list: HTMLElement): number {
  return Number.parseFloat(list.style.getPropertyValue(CHAT_FOOTER_SPACE_PROPERTY)) || 0;
}

/** 读取动画当帧的真实占高；发送强关隐藏插槽后自然为零。 */
export function composerInlinePanelHeight(footer: HTMLElement): number {
  return footer.querySelector<HTMLElement>(COMPOSER_PANEL_SLOT_SELECTOR)?.getBoundingClientRect().height ?? 0;
}

export function effectiveFooterHeight(footer: HTMLElement): number {
  return Math.max(0, footer.getBoundingClientRect().height - composerInlinePanelHeight(footer));
}

/** 同步有效留白，并报告本次是否写入，供观察器过滤纯面板动画帧。 */
export function syncChatFooterSpaceDetailed(list: HTMLElement, footer: HTMLElement | null = chatFooterOf(list)): { height: number; changed: boolean } {
  const height = footer?.isConnected ? effectiveFooterHeight(footer) : 0;
  const changed = Math.abs(height - chatFooterSpace(list)) > 0.01 || !list.style.getPropertyValue(CHAT_FOOTER_SPACE_PROPERTY);
  if (changed) list.style.setProperty(CHAT_FOOTER_SPACE_PROPERTY, `${height}px`);
  return { height, changed };
}

/**
 * 按输入区有效高度同步列表底部留白，保留原数值返回契约。
 * 写入发生在读取滚动几何之前：发送过渡逐帧改变输入区高度时，同一帧内的 scrollHeight 已包含新留白。
 */
export function syncChatFooterSpace(list: HTMLElement, footer: HTMLElement | null = chatFooterOf(list)): number {
  return syncChatFooterSpaceDetailed(list, footer).height;
}
