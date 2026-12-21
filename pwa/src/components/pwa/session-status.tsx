import type { ProviderBinding } from "@pi-deck/protocol/control";
import { GitBranch } from "lucide-react";
import { useLayoutEffect, useState } from "react";
import type { SessionStatusView } from "@/lib/pwa/session-status";
import { useI18n } from "@/lib/i18n";
import { presenceProps, usePresence } from "./use-presence";
import { ProviderQuotaSection } from "./provider-quota-section";
import { useProviderQuotaCardVisibility, type ProviderQuotaSource } from "./provider-quota";

export type SessionStatusProps = { view: SessionStatusView; preparing?: boolean; title: string; deviceName?: string | null; cwd?: string | null; worktree?: string; providerBinding?: ProviderBinding; providerModel?: string; providerChannel?: string; quotaSource?: ProviderQuotaSource };

// 调用方每次渲染都会新建 props 对象；按字段比较，内容不变时 usePresence 不必为同步保留值再渲染一次。
function sameStatus(left: SessionStatusProps, right: SessionStatusProps): boolean {
  // 非实时状态只有类型，没有数据（离线视图也是每次新建的对象），按类型比较即可。
  const sameView = left.view === right.view || (left.view.kind !== "ready" && left.view.kind === right.view.kind);
  return sameView && left.preparing === right.preparing && left.title === right.title && left.deviceName === right.deviceName && left.cwd === right.cwd && left.providerBinding === right.providerBinding && left.providerModel === right.providerModel && left.providerChannel === right.providerChannel && left.worktree === right.worktree && left.quotaSource === right.quotaSource;
}

/** 只对外壳做淡出；状态切换原位替换，不保留过期数值或叠加占位文案。 */
export function SessionStatusCard({ status }: { status?: SessionStatusProps }) {
  const { t } = useI18n();
  const presence = usePresence(status ?? null, sameStatus);
  const [surface, setSurface] = useState<HTMLElement | null>(null);
  const quotaVisible = useProviderQuotaCardVisibility(surface, Boolean(status?.quotaSource));
  // 分支、分组和扩展行数不固定。交接只保留外壳尺寸，不挂载旧会话的数值和订阅。
  useLayoutEffect(() => {
    if (!surface || status?.view.kind !== "ready") return;
    const observer = new ResizeObserver(([entry]) => {
      surface.style.setProperty("--pwa-status-ready-height", `${entry.borderBoxSize[0].blockSize}px`);
    });
    observer.observe(surface, { box: "border-box" });
    return () => observer.disconnect();
  }, [surface, status?.view.kind]);
  if (!presence.rendered) return null;
  const content = status ?? (presence.rendered.view.kind !== "ready" ? presence.rendered : undefined);
  return <aside ref={setSurface} className="pwa-session-status-card pwa-presence" aria-label={t.sessionStatus.title}
    aria-busy={status?.view.kind === "loading" || undefined} {...presenceProps(presence)}>
    <h2>{t.sessionStatus.title}</h2>
    {content && !content.preparing ? <SessionStatusContent {...content} quotaVisible={quotaVisible} /> : null}
  </aside>;
}

export function formatStatusTokens(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (value < 1_000_000) return `${Math.round(value / 1_000)}k`;
  if (value < 10_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  return `${Math.round(value / 1_000_000)}M`;
}

/** 占用饼图：细外框加扇形，与数值同号；占用未知时只留虚线外框。 */
function ContextPie({ percent, level }: { percent: number | null; level: string | null }) {
  const filled = percent === null ? null : Math.max(0, Math.min(100, percent));
  return <svg className="pwa-session-status-pie" viewBox="0 0 24 24" data-level={level ?? "unknown"} aria-hidden="true">
    <circle className="pwa-session-status-pie-track" cx="12" cy="12" r="10" pathLength={100} />
    {filled === null ? null : <circle className="pwa-session-status-pie-fill" cx="12" cy="12" r="5" pathLength={100} strokeDasharray={`${filled} 100`} />}
  </svg>;
}

function BranchGlyph() {
  return <GitBranch aria-hidden="true" className="pwa-session-status-branch-icon" />;
}

export function SessionStatusContent({ view, title, deviceName, cwd, worktree, providerBinding, providerModel, providerChannel, quotaSource, mobile = false, quotaVisible = true }: SessionStatusProps & { mobile?: boolean; quotaVisible?: boolean }) {
  const { t, locale } = useI18n();
  const en = locale === 'en';
  const copy = t.sessionStatus;
  const status = view.kind === "ready" ? view.status : null;
  const context = status?.context;
  const percent = context && context.tokens !== null ? context.tokens / context.window * 100 : null;
  const level = context?.level ?? null;
  const extensions = (section?: "context" | "usage" | "session") => status?.extensions.filter((entry) => entry.section === section) ?? [];
  const extensionRows = (section?: "context" | "usage" | "session") => extensions(section).map((entry) => <div className="pwa-session-status-row" key={entry.key}><dt>{entry.label}</dt><dd title={entry.text} data-tone={entry.tone}>{entry.text}</dd></div>);
  const row = (label: string, value: string) => <div className="pwa-session-status-row" key={label}><dt>{label}</dt><dd>{value}</dd></div>;
  const levelTag = level === "high" || level === "full" ? <span className="pwa-session-status-level" data-level={level}>{level === "high" ? copy.high : copy.full}</span> : null;
  const contextMeta = context ? `${context.tokens === null ? `${copy.window} ${formatStatusTokens(context.window)}` : `${formatStatusTokens(context.tokens)} / ${formatStatusTokens(context.window)}`} · ${context.auto_compact ? copy.autoCompact : copy.autoCompactOff}` : "";
  const contextRow = context ? <div className="pwa-session-status-row pwa-session-status-context-row">
    <dt className="pwa-session-status-context-key">{mobile ? copy.occupied : copy.context}{levelTag}</dt>
    <dd className="pwa-session-status-percent"><ContextPie percent={percent} level={level} />{percent === null ? null : `${percent.toFixed(1)}%`}</dd>
    <dd className="pwa-session-status-meta">{contextMeta}</dd>
  </div> : null;
  const providerRows = providerBinding && <>
    {row(en ? 'Group' : '分组', providerBinding.groupName ?? (providerBinding.groupId ? '—' : en ? 'Not selected' : '未选择'))}
    {row(en ? 'Current model' : '当前模型', providerModel ?? '—')}
    {row(en ? 'Channel' : '渠道', providerBinding.stale ? (en ? 'Binding expired. Select a group again.' : '绑定已失效，请重新选择分组') : providerChannel ?? providerBinding.channel ?? '—')}
    {row(en ? 'Image account' : '生图账号', providerBinding.stale ? '—' : providerBinding.imageAccount ?? (en ? 'Not bound' : '未绑定'))}
  </>;
  const sessionInfo = <>
    <div className="pwa-session-status-row pwa-session-status-stack">
      <dt className="pwa-sr-only">{copy.name}</dt>
      <dd className="pwa-session-status-name">{title}</dd>
      {deviceName ? <dd className="pwa-session-status-meta">{deviceName}</dd> : null}
    </div>
    {cwd ? <div className="pwa-session-status-row pwa-session-status-stack pwa-session-status-path"><dt>{t.actions.workingDirectory}</dt><dd><textarea className="pwa-session-info-cwd" aria-label={t.actions.workingDirectory} readOnly value={cwd} rows={1} /></dd></div> : null}
    {providerRows}
    {worktree ? <div className="pwa-session-status-row pwa-session-status-stack"><dt>{copy.worktree}</dt><dd>{worktree}</dd></div> : null}
    {status?.branch ? <div className="pwa-session-status-row pwa-session-status-stack"><dt>{copy.branch}</dt><dd className="pwa-session-status-branch"><BranchGlyph /><span title={status.branch}>{status.branch}</span></dd></div> : null}
    {extensionRows("session")}
  </>;
  if (!status) return <div className="pwa-session-status-content" data-mobile={mobile || undefined}>
    <p className="pwa-session-status-note" role="status">{copy[view.kind === "ready" ? "unavailable" : view.kind]}</p>
    {mobile ? <section className="pwa-session-status-section"><h3>{copy.session}</h3><dl className="pwa-session-status-group">{sessionInfo}</dl></section> : null}
  </div>;
  const quotaGroupId = providerBinding?.stale ? null : providerBinding?.groupId;
  const quota = quotaSource && quotaGroupId && (quotaVisible || mobile) ? <ProviderQuotaSection key={JSON.stringify([quotaSource.scope, quotaGroupId])} groupId={quotaGroupId} subscribe={quotaSource.subscribe} active={quotaVisible} mobile={mobile} /> : null;
  const cacheHitRows = status.usage.cache_read + status.usage.cache_write > 0 ? <>
    {status.usage.cache_hit_rate_session !== null ? row(copy.cacheHit, `${status.usage.cache_hit_rate_session.toFixed(1)}%`) : null}
    {status.usage.cache_hit_rate_latest !== null ? row(copy.cacheHitLatest, `${status.usage.cache_hit_rate_latest.toFixed(1)}%`) : null}
  </> : null;
  const usageRows = <>
    {row(copy.input, formatStatusTokens(status.usage.input))}{row(copy.output, formatStatusTokens(status.usage.output))}
    {row(copy.cacheRead, formatStatusTokens(status.usage.cache_read))}{row(copy.cacheWrite, formatStatusTokens(status.usage.cache_write))}
    {cacheHitRows}{row(copy.cost, `$${status.usage.cost.toFixed(3)}`)}
  </>;
  if (mobile) return <div className="pwa-session-status-content" data-mobile>
    {context || extensions("context").length ? <section className="pwa-session-status-section"><h3>{copy.context}</h3><dl className="pwa-session-status-group">{contextRow}{extensionRows("context")}</dl></section> : null}
    <section className="pwa-session-status-section"><h3>{copy.usage}</h3><dl className="pwa-session-status-group">{usageRows}{extensionRows("usage")}</dl><p className="pwa-session-status-note">{copy.usageNote}</p></section>
    {extensions().length ? <section className="pwa-session-status-section" aria-label={copy.otherStatus}><dl className="pwa-session-status-group">{extensionRows()}</dl></section> : null}
    <section className="pwa-session-status-section"><h3>{copy.session}</h3><dl className="pwa-session-status-group">{sessionInfo}</dl></section>
    {quota}
  </div>;
  return <div className="pwa-session-status-content">
    {context || extensions("context").length ? <div className="pwa-session-status-block"><dl className="pwa-session-status-list">{contextRow}{extensionRows("context")}</dl></div> : null}
    <div className="pwa-session-status-block"><dl className="pwa-session-status-list">{usageRows}{extensionRows("usage")}</dl></div>
    {extensions().length ? <div className="pwa-session-status-block"><dl className="pwa-session-status-list">{extensionRows()}</dl></div> : null}
    {providerRows && <div className="pwa-session-status-block"><dl className="pwa-session-status-list">{providerRows}</dl></div>}
    {quota}
    {status.branch || extensions("session").length ? <div className="pwa-session-status-block">
      {status.branch ? <div className="pwa-session-status-row pwa-session-status-branch-row"><span className="pwa-sr-only">{copy.branch}</span><BranchGlyph /><span className="pwa-session-status-branch-text" title={status.branch}>{status.branch}</span></div> : null}
      {extensions("session").length ? <dl className="pwa-session-status-list">{extensionRows("session")}</dl> : null}
    </div> : null}
  </div>;
}
