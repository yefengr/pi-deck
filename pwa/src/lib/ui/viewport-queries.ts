/**
 * 主布局唯一断点（DESIGN「断点」）：宽度 ≥ 768px 为桌面。媒体查询不能引用 CSS 变量，
 * 正式 CSS 写作 `max-width: 767.98px`，Mantine `sm` 为 48em；三处由 pwa-script-token-guard 对齐。
 */
export const MOBILE_LAYOUT_QUERY = "(max-width: 767.98px)";
export const DESKTOP_LAYOUT_QUERY = "(min-width: 768px)";
export const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";
/** 会话状态用抽屉还是独立状态卡；不改变工作区的桌面／移动布局。 */
export const CHAT_STATUS_DRAWER_QUERY = "(max-width: 1280px)";
/** 以触屏为主要输入的设备，与正式 CSS 中触屏专属规则的媒体查询一致。 */
export const TOUCH_INPUT_QUERY = "(any-pointer: coarse), (hover: none)";
