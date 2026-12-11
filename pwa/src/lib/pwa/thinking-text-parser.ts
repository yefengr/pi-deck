const SUMMARY_LIMIT = 240;
const whitespace = /\s/;
const lineBreak = /[\r\n\u2028\u2029]/;

/** 预览只清理明显的加粗和行内代码标记，不把乘号等单个星号当作格式。 */
export function isThinkingFormatMarker(text: string, offset: number): boolean {
  const char = text[offset];
  return char === "`" || (char === "*" && (text[offset - 1] === "*" || text[offset + 1] === "*"));
}

/** 同一 epoch 的前缀由展示 buffer 保证不变；找到非空开头后，不再扫描后面的正文。 */
export class ThinkingTextParser {
  /** 已检查的 UTF-16 长度，用来验证追加和正式条目接管的工作量。 */
  scannedCharacters = 0;
  private epoch?: object;
  private streaming?: boolean;
  private textLength = 0;
  private untrustedText?: string;
  private offset = 0;
  private summary = "";
  private space = false;
  private done = false;

  read(text: string, epoch?: object, streaming?: boolean): string | undefined {
    const trusted = epoch !== undefined && epoch === this.epoch && text.length >= this.textLength;
    const unchanged = epoch === undefined && this.epoch === undefined && this.untrustedText === text;
    if (this.streaming !== streaming || (!trusted && !unchanged)) {
      this.offset = 0;
      this.summary = "";
      this.space = false;
      this.done = false;
    }
    this.epoch = epoch;
    this.streaming = streaming;
    this.textLength = text.length;
    this.untrustedText = epoch === undefined ? text : undefined;

    while (!this.done && this.offset < text.length) {
      const point = text.codePointAt(this.offset)!;
      // 追加刚好停在代理对中间时，等低位到来再处理，摘要与截断均不显示半个字符。
      if (point >= 0xd800 && point <= 0xdbff && this.offset === text.length - 1) break;
      const char = String.fromCodePoint(point);
      const formatMarker = isThinkingFormatMarker(text, this.offset);
      // 末尾的单个星号可能是下一片加粗标记的开头，先不提交到摘要。
      if (!formatMarker && char === "*" && streaming && this.offset === text.length - 1) break;
      this.offset += char.length;
      this.scannedCharacters += char.length;
      if (lineBreak.test(char)) {
        this.done = !!this.summary;
        this.space = false;
      } else if (whitespace.test(char)) {
        this.space = !!this.summary;
      } else if (!formatMarker) {
        const next = this.space ? ` ${char}` : char;
        if (this.summary.length + next.length > SUMMARY_LIMIT) {
          this.done = true;
          break;
        }
        this.summary += next;
        this.space = false;
        this.done = this.summary.length === SUMMARY_LIMIT;
      }
    }
    return this.summary || undefined;
  }
}
