import type { Theme, ThemeBg, ThemeColor } from '@earendil-works/pi-coding-agent';
import type { Sdk } from './runtime.js';

// RPC 模式没有 TUI；当前锁定的 SDK 要求 Theme 的前景与背景槽位完整，否则扩展调用 fg/bg/style 会抛 Unknown theme color。
// 全部取空字符串表示终端默认色，保持原实现的 no-op 语义（setStatus 本身也是 no-op）。
const foreground = {
  accent: '', border: '', borderAccent: '', borderMuted: '',
  success: '', error: '', warning: '', muted: '', dim: '', text: '', thinkingText: '',
  scrollbarTrack: '', scrollbarThumb: '', searchMatchText: '', userMessageText: '',
  customMessageText: '', customMessageLabel: '', toolTitle: '', toolOutput: '',
  mdHeading: '', mdLink: '', mdLinkUrl: '', mdCode: '', mdCodeBlock: '', mdCodeBlockBorder: '',
  mdQuote: '', mdQuoteBorder: '', mdHr: '', mdListBullet: '',
  toolDiffAdded: '', toolDiffRemoved: '', toolDiffContext: '',
  syntaxComment: '', syntaxKeyword: '', syntaxFunction: '', syntaxVariable: '', syntaxString: '',
  syntaxNumber: '', syntaxType: '', syntaxOperator: '', syntaxPunctuation: '',
  thinkingOff: '', thinkingMinimal: '', thinkingLow: '', thinkingMedium: '', thinkingHigh: '',
  thinkingXhigh: '', thinkingMax: '', bashMode: '',
} satisfies Record<ThemeColor, ''>;

const background = {
  selectedBg: '', searchMatchBg: '', userMessageBg: '', customMessageBg: '',
  toolPendingBg: '', toolSuccessBg: '', toolErrorBg: '',
} satisfies Record<ThemeBg, ''>;

export function createHeadlessTheme(sdk: Sdk): Theme {
  return new sdk.Theme(foreground, background, '256color');
}
