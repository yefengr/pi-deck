import { createContext, useContext, useState, type MouseEvent } from "react";
import { Lightbulb } from "lucide-react";
import { useReaderTrigger } from "./reader-layout";

import { useI18n } from "@/lib/i18n";
import type { ThinkingEntry } from "@/lib/pwa/timeline-presentation";
import { ThinkingTextParser } from "@/lib/pwa/thinking-text-parser";
import type { ProcessStatus } from "./process-group-state";
import { ThinkingTailPreview } from "./thinking-tail-preview";
import { useToolIndicatorRef } from "./tool-indicator-visibility";
import { useThinkingHeading } from "./use-thinking-heading";

const NO_KEYS: readonly string[] = [];

/**
 * 同一过程组内按思考条目共享解析器：开头摘要在组头与明细之间移交时，不重新扫描。
 * 没有提供方时（组外复用）各自持有解析器。
 */
export const ThinkingParserContext = createContext<Map<string, ThinkingTextParser> | null>(null);

function useThinkingParser(key: string): ThinkingTextParser {
  const shared = useContext(ThinkingParserContext);
  const [local] = useState(() => new ThinkingTextParser());
  if (shared === null) return local;
  let parser = shared.get(key);
  if (parser === undefined) {
    parser = new ThinkingTextParser();
    shared.set(key, parser);
  }
  return parser;
}

type ThinkingProcessHeadingProps = {
  entry: ThinkingEntry;
  className?: string;
  /** 组头传入推导后的状态，避免缓冲尾巴或停机残留继续显示运行占位。 */
  status?: ProcessStatus;
};

/** 只输出有界合并后的开头摘要，不复制正文渲染，也不伸缩槽位。 */
export function ThinkingProcessHeading({ entry, className, status }: ThinkingProcessHeadingProps) {
  const { t } = useI18n();
  const running = status === undefined ? entry.streaming : status === "running";
  // 解析按数据是否仍在流式增长增量进行；展示状态只决定占位文案，被取代的缓冲尾巴也不能退回整段重扫。
  const epoch = entry.streaming ? entry.thinkingTextEpoch : undefined;
  const parser = useThinkingParser(entry.key);
  const heading = useThinkingHeading(parser.read(entry.text, epoch, entry.streaming), entry.streaming, epoch);
  const title = heading ?? (running ? t.timeline.thinking : t.timeline.thinkingTrace);
  return <span className={className ? `pwa-process-thinking-heading ${className}` : "pwa-process-thinking-heading"} title={title}>{title}</span>;
}

type ThinkingProcessRowProps = {
  entry: ThinkingEntry;
  status: ProcessStatus;
  /** 开头摘要归组头：本行显示尾部，移交时在原按钮中换回摘要。 */
  headingInHead?: boolean;
  onRead: (trigger: HTMLButtonElement) => void;
};

/** 思考明细共用一个单行阅读入口；只有空思考不提供入口。 */
export function ThinkingProcessRow({ entry, status, headingInHead = false, onRead }: ThinkingProcessRowProps) {
  const { t } = useI18n();
  const trigger = useReaderTrigger();
  const indicatorRef = useToolIndicatorRef(status === "running" && !headingInHead ? [entry.key] : NO_KEYS);
  const [previousInHead, setPreviousInHead] = useState(headingInHead);
  const [reveal, setReveal] = useState(false);
  if (previousInHead !== headingInHead) {
    setPreviousInHead(headingInHead);
    setReveal(!headingInHead);
  }
  const hasText = /\S/.test(entry.text);
  const body = <>
    <span className={`pwa-process-status-slot pwa-process-status-${status}`} aria-hidden="true">
      {!headingInHead && <Lightbulb ref={indicatorRef} size={16} />}
    </span>
    {headingInHead
      ? <ThinkingTailPreview text={entry.text} />
      : <ThinkingProcessHeading entry={entry} status={status} className={reveal ? "pwa-row-enter" : undefined} />}
  </>;
  const read = (event: MouseEvent<HTMLButtonElement>) => onRead(event.currentTarget);
  return <div className="pwa-thinking-process-row" data-heading-in-head={headingInHead ? "" : undefined}>
    {hasText
      ? <button className="pwa-thinking-process-row-action" type="button" {...trigger} aria-label={t.timeline.readThinking} onClick={read}>{body}</button>
      : !headingInHead && <div className="pwa-thinking-process-row-static">{body}</div>}
  </div>;
}
