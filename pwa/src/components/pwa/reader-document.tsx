import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ActionIcon } from "@mantine/core";
import { Code2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { ReaderToc } from "./reader-toc";
import { FileTextContent, type DocumentHeading } from "./file-text-content";
import "./reader-document.css";

export type ReaderDocumentProps = {
  text: string;
  markdown: boolean;
  allowFrontmatter?: boolean;
  partial?: boolean;
  sourceLabel?: string;
  fileInfo?: string;
  onHeadings?: (headings: readonly DocumentHeading[]) => void;
  onPreviewChange?: (preview: boolean) => void;
  initialSource?: boolean;
  source?: boolean;
  onMarkdownChange?: (view: MarkdownView | null) => void;
  startLine?: number;
  endLine?: number;
};

type MarkdownView = { source: boolean; partial: boolean };
type DocumentState = MarkdownView & { identity: string; headings: readonly DocumentHeading[] };

/** 正文挂载后才有可靠的初始模式。后续流式更新只更新部分预览标志，不覆盖用户选择。 */
export function useReaderDocument(identity: string, scroll: HTMLElement | null) {
  const { t } = useI18n();
  const [state, setState] = useState<DocumentState | null>(null);
  const view = state?.identity === identity ? state : null;
  const onMarkdownChange = useCallback((next: MarkdownView | null) => {
    setState(previous => {
      if (!next) return previous?.identity === identity ? null : previous;
      if (previous?.identity === identity) return { ...previous, partial: next.partial };
      return { ...next, identity, headings: [] };
    });
  }, [identity]);
  const onHeadings = useCallback((headings: readonly DocumentHeading[]) => {
    setState(previous => previous?.identity === identity ? { ...previous, headings } : previous);
  }, [identity]);
  const toggle = () => setState(previous => previous && { ...previous, source: !previous.source, headings: [] });
  const actions = view && <>
    <ActionIcon className="pwa-icon-button pwa-reader-source-toggle" aria-label={t.files.source} aria-pressed={view.source}
      title={view.source ? t.files.showPreview : t.files.showSource} onClick={toggle}><Code2 size={20} aria-hidden="true" /></ActionIcon>
    {!view.source && <ReaderToc key={identity} headings={view.headings} scroll={scroll} partial={view.partial} />}
  </>;
  return { actions, props: { source: view?.source, onMarkdownChange, onHeadings } };
}

function sourceLines(text: string, startLine: number, endLine?: number) {
  const result = text.split("\n");
  const expected = endLine === undefined ? undefined : endLine - startLine + 1;
  // 续读范围能证明末尾空行属于本段；其余末尾换行只终止最后一行。
  if (result.length > 1 && result.at(-1) === "" && expected !== result.length) result.pop();
  return result;
}

function NumberedSource({ lines, startLine }: { lines: readonly string[]; startLine: number }) {
  const lineWidth = `${String(startLine + lines.length - 1).length}ch`;
  return <pre className="pwa-reader-source pwa-file-plain" style={{ "--pwa-reader-line-width": lineWidth } as CSSProperties}>{lines.map((line, index) => <span className="pwa-reader-source-row" key={index}>
    <span className="pwa-reader-line-number" aria-hidden="true">{startLine + index}</span><span className="pwa-reader-source-text">{line}</span>
  </span>)}</pre>;
}

export function ReaderDocument({ text, markdown, allowFrontmatter = true, partial = false, sourceLabel, fileInfo, onHeadings, onPreviewChange, initialSource, source, onMarkdownChange, startLine, endLine }: ReaderDocumentProps) {
  const { t } = useI18n();
  const preview = markdown && !(source ?? initialSource ?? partial);
  useLayoutEffect(() => {
    if (markdown) onMarkdownChange?.({ source: initialSource ?? partial, partial });
  }, [markdown, initialSource, partial, onMarkdownChange]);
  useLayoutEffect(() => {
    if (markdown) return () => onMarkdownChange?.(null);
  }, [markdown, onMarkdownChange]);
  const callbacks = useRef({ onHeadings, onPreviewChange });
  useLayoutEffect(() => { callbacks.current = { onHeadings, onPreviewChange }; }, [onHeadings, onPreviewChange]);
  // 通知由视图状态驱动，父组件内联回调的身份变化不能重复清空目录。
  useEffect(() => { callbacks.current.onPreviewChange?.(preview); }, [preview]);
  useEffect(() => { if (!preview) callbacks.current.onHeadings?.([]); }, [preview]);
  const lines = useMemo(() => startLine === undefined ? [] : sourceLines(text, startLine, endLine), [text, startLine, endLine]);
  const numbered = Number.isSafeInteger(startLine) && startLine! > 0 && lines.length - 1 <= Number.MAX_SAFE_INTEGER - startLine!;
  return <div className="pwa-reader-document" data-reader-preview={preview || undefined}>
    {fileInfo || sourceLabel || !markdown ? <div className={`pwa-reader-meta-line ${fileInfo ? "pwa-reader-file-info" : "pwa-reader-source-label"}`}>
      {fileInfo ?? <>{sourceLabel ?? t.files.plainText}{markdown ? ` · ${t.files.markdown}` : ""}</>}
    </div> : null}
    {preview ? <FileTextContent text={text} markdown allowFrontmatter={allowFrontmatter && (startLine === undefined || startLine === 1)} onHeadings={onHeadings} /> : <>
      {numbered ? <NumberedSource lines={lines} startLine={startLine!} /> : <FileTextContent text={text} markdown={false} />}
    </>}
  </div>;
}
