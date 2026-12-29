import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

// 自动命名与通知都必须先检查完整内容，不能先截出凭据或路径前缀。
export const CREDENTIAL = /(?:password|passwd|secret|api[ _-]?key|token|authorization|cookie|密码|口令|密钥|令牌|验证码|凭据|bearer\s|private key|\bsk-|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|[a-z\d_-]{32,})/iu;
export const ENVELOPE = /<(?:system|developer|environment|skill|tool|attachments?|context|summary|instructions)\b|^[ \t]*(?:system|developer|tool)\s*:/imu;
export const PATH_SEPARATOR = /[\\/]/u;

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
    if (CREDENTIAL.test(cleaned) || ENVELOPE.test(cleaned) || PATH_SEPARATOR.test(cleaned) ||
        /[\p{Cc}\p{Cs}\p{Bidi_Control}`]|(?:https?|file|data|mailto):|(?:%2f|%5c)/iu.test(cleaned)) return;
    let result = '';
    for (const character of cleaned) {
      if (result.length + character.length > maxChars) break;
      result += character;
    }
    return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(result) ? result.trimEnd() : undefined;
  } catch { return; }
}
