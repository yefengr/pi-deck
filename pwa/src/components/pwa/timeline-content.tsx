import { Fragment, isValidElement, memo, useMemo, type ReactNode } from "react";
import ReactMarkdown, { type Components, type Options as MarkdownOptions } from "react-markdown";
import remarkGfm from "remark-gfm";
import { fileReferencePath, type FileReference } from "@pi-deck/protocol/session";
import { useI18n } from "@/lib/i18n";
import { highlightCode, languageForFence } from "@/lib/pwa/code-highlight";
import { CopyButton } from "./copy-button";
import { FileReferenceLink } from "./file-reference";
import { markdownTableComponents } from "./markdown-table";
import { closeStreamingInline, rehypeStreamReveal, splitMarkdownChunks, type MarkdownChunk } from "@/lib/pwa/markdown-stream";
import "./timeline-content.css";

/** 顶部标题栏放围栏语言名与复制按钮，代码区只负责横向滚动，长行不会滚到按钮下方。 */
// 流式追加只改变消息尾部时，闭合代码块的三个标量输入不变；memo 保留其 DOM、复制状态与高亮缓存。
const CodeBlock = memo(function CodeBlock({ text, language, label }: { text: string; language: string | undefined; label: string | undefined }) {
  const { t } = useI18n();
  const html = useMemo(() => highlightCode(text, language), [language, text]);
  return <div className="pwa-code-block">
    <div className="pwa-code-head">
      <span className="pwa-code-language">{label}</span>
      <CopyButton className="pwa-code-copy" text={text} label={t.timeline.copyCode} />
    </div>
    <pre>{html === undefined ? <code>{text}</code> : <code className={`hljs language-${language}`} dangerouslySetInnerHTML={{ __html: html }} />}</pre>
  </div>;
});

const remarkPlugins = [remarkGfm];

// 网页链接在新标签页打开，不向目标页暴露来源窗口。
const WebLink: NonNullable<Components["a"]> = ({ href, title, children }) => <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>;

const markdownComponents: Components = {
  a: WebLink,
  pre: ({ children }) => {
    const code = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children.props : null;
    const text = String(code?.children ?? "").replace(/\n$/, "");
    const fence = /(?:^|\s)language-([\w+#.-]+)/.exec(code?.className ?? "")?.[1];
    return <CodeBlock text={text} language={languageForFence(fence)} label={fence?.trim().toLowerCase() || undefined} />;
  },
  ...markdownTableComponents,
};

const NO_MARKS: readonly number[] = [];

function sameMarks(a: readonly number[], b: readonly number[]): boolean {
  return a === b || a.length === b.length && a.every((mark, index) => mark === b[index]);
}

/** 只保留与本块重叠的新显示片段；每段从标记起点延续到下一个标记或正文末尾。 */
function chunkMarks(marks: readonly number[], chunk: MarkdownChunk, textLength: number): readonly number[] {
  const chunkEnd = chunk.offset + chunk.text.length;
  const overlapping = marks.filter((mark, index) => mark < chunkEnd && (marks[index + 1] ?? textLength) > chunk.offset);
  return overlapping.length ? overlapping : NO_MARKS;
}

// undefined 为其他 Markdown；null 为不能发起读取的助手正文。
type FileOrigin = Omit<FileReference, "offset"> | null | undefined;
type MarkdownChunkProps = { text: string; base: number; marks: readonly number[]; fileOrigin?: FileOrigin };

// 流式追加通常只改变最后一块；正式事件接管时即使文案不变，也要更新链接位置。
const MarkdownChunkView = memo(function MarkdownChunkView({ text, base, marks, fileOrigin }: MarkdownChunkProps) {
  const components = useMemo<Components>(() => fileOrigin === undefined ? markdownComponents : {
    ...markdownComponents,
    a: function AssistantLink(props) {
      const path = props.href === undefined ? null : fileReferencePath(props.href);
      if (path === null) return <WebLink {...props} />;
      const offset = props.node?.position?.start.offset;
      const reference = fileOrigin && offset !== undefined ? { ...fileOrigin, offset: base + offset } : undefined;
      return <FileReferenceLink reference={reference} videoHint={/\.mp4$/i.test(path)} imageHint={/\.(?:png|jpe?g|webp|gif)$/i.test(path)} title={props.title}>{props.children}</FileReferenceLink>;
    },
  }, [base, fileOrigin]);
  const rehypePlugins: MarkdownOptions["rehypePlugins"] = marks.length ? [[rehypeStreamReveal, { source: text, base, marks }]] : undefined;
  return <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>{text}</ReactMarkdown>;
}, (a, b) => a.text === b.text && a.base === b.base && a.fileOrigin === b.fileOrigin && sameMarks(a.marks, b.marks));

/**
 * 历史消息正文在流式追加时保持不变；reveal 为流式新显示文字的起点，用于淡入。
 * streaming 时最后一块临时补闭合未完成的行内标记，避免出现字面量或误解析的闪烁。
 */
export const MarkdownContent = memo(function MarkdownContent({ text, reveal = NO_MARKS, streaming = false, fileOrigin }: { text: string; reveal?: readonly number[]; streaming?: boolean; fileOrigin?: FileOrigin }) {
  const chunks = useMemo(() => splitMarkdownChunks(text), [text]);
  // 整体解析在相邻块之间留一个换行文本节点；分块渲染保持同样的 DOM 与 textContent。
  return <div className="pwa-markdown">{chunks.map((chunk, index) => <Fragment key={index}>
    {index > 0 ? "\n" : null}
    <MarkdownChunkView text={streaming && index === chunks.length - 1 ? closeStreamingInline(chunk.text) : chunk.text} base={chunk.offset} marks={chunkMarks(reveal, chunk, text.length)} fileOrigin={fileOrigin} />
  </Fragment>)}</div>;
});
