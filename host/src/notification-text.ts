import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

// 自动命名与通知都必须先检查完整内容，不能先截出凭据或路径前缀。
export const CREDENTIAL = /(?:password|passwd|secret|api[ _-]?key|token|authorization|cookie|密码|口令|密钥|令牌|验证码|凭据|bearer\s|private key|\bsk-|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|[a-z\d_-]{32,})/iu;
export const ENVELOPE = /<(?:system|developer|environment|skill|tool|attachments?|context|summary|instructions)\b|^[ \t]*(?:system|developer|tool)\s*:/imu;
export const PATH_SEPARATOR = /[\\/]/u;

const UNSAFE_TEXT = /[\p{Cc}\p{Cs}\p{Bidi_Control}`]|(?:https?|file|data|mailto):|(?:%2f|%5c)/iu;
const VISIBLE = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;

function unsafe(text: string): boolean {
  return CREDENTIAL.test(text) || ENVELOPE.test(text) || PATH_SEPARATOR.test(text) || UNSAFE_TEXT.test(text);
}

export const MAX_NOTIFICATION_TITLE = 110;
export const MAX_NOTIFICATION_MESSAGE = 500;
export type Notification = { title: string; message: string };

function line(raw: string, max: number): string {
  if (!raw.length || raw.length > max) throw new Error('通知文案长度不符合要求');
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(raw)) throw new Error('通知须使用单行纯文本');
  const text = raw.trim();
  if (!VISIBLE.test(text)) throw new Error('通知须包含文字、数字或表情');
  // trim 可能暴露行首的指令前缀，也可能去掉识别凭据所需的空白。
  if (unsafe(raw) || unsafe(text)) throw new Error('通知可能包含敏感内容或不支持的格式');
  return text;
}

/** 在 SDK 自动转换前验证原参数，返回新对象，避免工具钩子改写原调用。 */
export function parseNotification(raw: unknown): Notification {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 2 ||
      !('title' in raw) || !Object.hasOwn(raw, 'title') || typeof raw.title !== 'string' ||
      !('message' in raw) || !Object.hasOwn(raw, 'message') || typeof raw.message !== 'string') {
    throw new Error('通知参数只能包含 title 和 message 两个字符串');
  }
  return { title: line(raw.title, MAX_NOTIFICATION_TITLE), message: line(raw.message, MAX_NOTIFICATION_MESSAGE) };
}

/** 工具结果和私有 IPC 只接受已规范化的文案。 */
export function isNotification(value: unknown): value is Notification {
  try {
    const { title, message } = parseNotification(value);
    const original = value as Notification;
    return original.title === title && original.message === message;
  } catch { return false; }
}

const MAX_MARKDOWN_LENGTH = 32 * 1024;
const markdown = unified().use(remarkParse).use(remarkGfm).freeze();
type Node = ReturnType<typeof markdown.parse>['children'][number];

function plain(node: Node): string {
  switch (node.type) {
    case 'text': return node.value;
    case 'html': throw new Error('unsafe notification markup');
    case 'link':
      // 自动链接的标签就是目标，包括邮箱、无协议的 www 链接。
      if (node.children.some(part => part.type === 'text' && node.url.endsWith(part.value))) return ' ';
      break;
  }
  if (!('children' in node)) return ' '; // 不取图片、定义、代码或引用 ID。
  const inline = node.type === 'paragraph' || node.type === 'heading' || node.type === 'emphasis' || node.type === 'strong'
    || node.type === 'delete' || node.type === 'link' || node.type === 'linkReference';
  return node.children.map(plain).join(inline ? '' : ' ');
}

/** 不可安全展示时交给调用方用固定文案。maxChars 按 IPC/协议的 UTF-16 上限，不切开代理对。 */
export function notificationText(text: string | undefined, maxChars: number): string | undefined {
  if (!text || text.length > MAX_MARKDOWN_LENGTH || !Number.isSafeInteger(maxChars) || maxChars < 1 ||
      ENVELOPE.test(text) || CREDENTIAL.test(text) || /[\p{Cs}\p{Bidi_Control}]/u.test(text)) return;
  try {
    const cleaned = markdown.parse(text).children.map(plain).join(' ').replace(/\s+/gu, ' ').trim();
    if (unsafe(cleaned)) return;
    let result = '';
    for (const character of cleaned) {
      if (result.length + character.length > maxChars) break;
      result += character;
    }
    return VISIBLE.test(result) ? result.trimEnd() : undefined;
  } catch { return; }
}
