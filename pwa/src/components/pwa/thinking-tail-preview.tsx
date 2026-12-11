import { useLayoutEffect, useRef, type ReactNode } from "react";
import { STREAM_REVEAL_CLASS } from "@/lib/pwa/markdown-stream";
import { isThinkingFormatMarker } from "@/lib/pwa/thinking-text-parser";
import { useStreamRevealAnimation, useStreamRevealMarks } from "./use-stream-reveal";

/** 单行只需排版末尾一小段，不替长思考排版全文。 */
const TAIL_CHARS = 320;

function splitsSurrogatePair(text: string, offset: number): boolean {
  const left = text.charCodeAt(offset - 1);
  const right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

/** 视觉进度不对读屏播报；全文仍从思考阅读器查看。 */
export function ThinkingTailPreview({ text }: { text: string }) {
  const root = useRef<HTMLSpanElement>(null);
  const marks = useStreamRevealMarks(text, true);
  useStreamRevealAnimation(root, marks);
  // 除流式追加以外，窗口变窄也会让旧字溢出。只在溢出时渐隐，短文本保留完整开头。
  useLayoutEffect(() => {
    const node = root.current;
    const line = node?.firstElementChild;
    if (!node || !(line instanceof HTMLElement)) return;
    const measure = () => {
      const inset = Number.parseFloat(getComputedStyle(node).paddingLeft) || 0;
      node.toggleAttribute("data-overflow", line.offsetWidth > node.clientWidth - inset + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    observer.observe(line);
    return () => observer.disconnect();
  }, []);

  const offset = Math.max(0, text.length - TAIL_CHARS);
  const start = splitsSurrogatePair(text, offset) ? offset + 1 : offset;
  // 淡入片段可能切开加粗符号；每片直接清理格式字符，不识别标题或排除正文行。
  const bounds = [start, ...marks.filter(mark => mark > start && !splitsSurrogatePair(text, mark))];
  let hasVisibleText = false;
  const parts: ReactNode[] = bounds.map((from, index) => {
    const to = bounds[index + 1] ?? text.length;
    const value = text.slice(from, to).replace(/[*`]/g, (char, offset: number) => isThinkingFormatMarker(text, from + offset) ? "" : char).replace(/\s+/g, " ");
    if (!value) return null;
    hasVisibleText ||= /\S/.test(value);
    return marks.includes(from)
      ? <span key={from} className={STREAM_REVEAL_CLASS} data-reveal-offset={from}>{value}</span>
      : <span key={from}>{value}</span>;
  });
  // 窗口暂时只有格式符时显示其字面值，阅读入口不变成空白或消失。
  const visible = hasVisibleText ? parts : text.slice(start).trim().replace(/\s+/g, " ");
  return <span ref={root} className="pwa-thinking-tail" aria-hidden="true"><span>{visible}</span></span>;
}
