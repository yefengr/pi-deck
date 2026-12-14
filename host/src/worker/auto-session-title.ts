import { MAX_DISPLAY_NAME_BYTES } from '@pi-deck/protocol/outer';
import { displaySessionName } from './session-name.js';

const MAX_TITLE_CHARS = 30;
const CREDENTIAL = /(?:password|passwd|secret|api[ _-]?key|token|authorization|cookie|密码|口令|密钥|令牌|验证码|凭据|bearer\s|private key|\bsk-|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|[a-z\d_-]{32,})/iu;
const ENVELOPE = /<(?:system|developer|environment|skill|tool|attachments?|context|summary|instructions)\b|^[ \t]*(?:system|developer|tool)\s*:/imu;

function withoutPath(word: string): string {
  if (!/[\\/]/u.test(word)) return word;
  // 中文提问和路径之间常没有空格，保留开头的提问，路径末尾的文字不猜测边界。
  return word.match(/^\p{Script=Han}+/u)?.[0] ?? ' ';
}

/** 只使用发送前的正文。名称可跨设备展示，先检查完整输入，避免截出路径或凭据前缀。 */
export function autoSessionTitle(text: string): string | undefined {
  if (ENVELOPE.test(text) || CREDENTIAL.test(text) || /[\p{Bidi_Control}\p{Cs}]/u.test(text)) return undefined;
  const cleaned = text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, ' ')
    .replace(/!?\[([^\]\n]{0,512})\]\([^()\n]*\)/gu, (match, label: string) => match.startsWith('!') ? ' ' : label)
    .replace(/`[^`\n]*`|"[^"\n]*"|'[^'\n]*'/gu, value => /[\\/]/u.test(value) ? ' ' : value)
    .replace(/[^\s，。；、！？]+/gu, withoutPath)
    .replace(/^[ \t]*(?:#{1,6}|>|[-+*]|\d+[.)])[ \t]+/gmu, '')
    .replace(/\*+|`+|~~|__|(?<!\w)_(?=\S)|(?<=\S)_(?!\w)/gu, '')
    .replace(/\s+/gu, ' ').trim();
  if (!cleaned || CREDENTIAL.test(cleaned) || /\p{Cc}/u.test(cleaned)) return undefined;
  let title = '';
  let count = 0;
  for (const character of cleaned) {
    if (++count > MAX_TITLE_CHARS || Buffer.byteLength(title + character) > MAX_DISPLAY_NAME_BYTES) break;
    title += character;
  }
  return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(title) ? displaySessionName(title.trimEnd()) : undefined;
}
