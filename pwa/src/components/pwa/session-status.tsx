import type { ProviderBinding } from "@pi-deck/protocol/control";
import { ChevronRight, GitBranch } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { StatusFold } from "./status-fold";
import { useWorkspaceTimelineEntry } from "./use-timeline-enter-fade";
import type { SessionStatusView } from "@/lib/pwa/session-status";
import { useI18n } from "@/lib/i18n";
import { presenceProps, usePresence } from "./use-presence";
import { ProviderQuotaSection } from "./provider-quota-section";
import { useProviderQuotaCardVisibility, type ProviderQuotaSource } from "./provider-quota";

export type SessionStatusProps = { view: SessionStatusView; preparing?: boolean; title: string; deviceName?: string | null; cwd?: string | null; worktree?: string; providerBinding?: ProviderBinding; providerModel?: string; providerChannel?: string; quotaSource?: ProviderQuotaSource };

export type StatusCardNotice = "unselected" | "newSession" | "offline" | "disconnected" | "unavailable";

export type StatusCardMotion = { ref: RefObject<HTMLDivElement | null>; switching: boolean; generation: number; offlineKey: string | null };

export function SessionStatusCard({ status, motion, yielding = false }: { status?: SessionStatusProps | StatusCardNotice; motion?: StatusCardMotion; yielding?: boolean }) {
  const { t } = useI18n();
  // 分屏只是让出空间，退场期间仍画当前会话的内容；真正离开会话时不保留旧状态。
  const presence = usePresence(status && !yielding ? true : null, Object.is, { exit: yielding ? "--pwa-duration-sidebar" : "--pwa-duration-fade" });
  const [surface, setSurface] = useState<HTMLElement | null>(null);
  const localRef = useRef<HTMLDivElement>(null);
  const content = motion?.ref ?? localRef;
  // 无缓存历史回读成功时正文会再次接入，已经显示的离线提示不重复淡入。
  const entry = useWorkspaceTimelineEntry(motion?.generation ?? 0, motion?.offlineKey ?? undefined);
  const [filling, setFilling] = useState(false);
  const session = typeof status === "object" ? status : undefined;
  const kind = typeof status === "string" ? status : status?.view.kind;
  const quotaVisible = useProviderQuotaCardVisibility(surface, Boolean(session?.quotaSource));
  const hold = motion?.switching || !status || kind === "loading" || kind === "disconnected" || kind === "unavailable" || kind === "unsupported";

  // 与正文共享代次，但独立消费入场：加载提示不占用新数值的淡入。
  useLayoutEffect(() => {
    if (content.current && !motion?.switching && kind && kind !== "loading") entry.start(content.current);
  }, [content, motion?.switching, kind, entry]);

  // 内层按内容自然排版，只改变外层高度，避免把过渡中的尺寸当成新目标。
  useLayoutEffect(() => {
    const body = content.current;
    const box = body?.parentElement;
    if (!surface || !body || !box) return;
    if (hold) {
      if (box.style.height) box.style.height = `${box.getBoundingClientRect().height}px`;
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      const height = entry.borderBoxSize[0].blockSize;
      // 手动折叠本身逐帧改变高度。外壳直接跟随，避免再缓动一次或被未完成的额度挡住。
      const folding = body.getAnimations({ subtree: true }).some(animation =>
        animation instanceof CSSTransition && animation.transitionProperty === "grid-template-rows");
      if (!folding && filling && height < box.getBoundingClientRect().height) return;
      box.style.transitionProperty = folding ? "none" : "";
      box.style.height = `${height}px`;
    });
    observer.observe(body, { box: "border-box" });
    return () => observer.disconnect();
  }, [surface, content, hold, filling]);
  if (!presence.rendered) return null;
  return <aside ref={setSurface} className="pwa-session-status-card pwa-presence" aria-label={t.sessionStatus.title}
    aria-busy={kind === "loading" || undefined} {...presenceProps(presence)}>
    <h2>{t.sessionStatus.title}</h2>
    <div className="pwa-status-size">
      <div ref={content} className="pwa-status-body">
        <SessionStatusContent status={status} quotaVisible={quotaVisible} onFillingChange={setFilling} />
      </div>
    </div>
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

const initialSections = { context: true, usage: false, group: true };

type StatusContentProps = {
  status?: SessionStatusProps | StatusCardNotice;
  mobile?: boolean;
  quotaVisible?: boolean;
  onFillingChange?: (filling: boolean) => void;
};

export function SessionStatusContent({ status: session, mobile = false, quotaVisible = true, onFillingChange }: StatusContentProps) {
  const { t } = useI18n();
  const copy = t.sessionStatus;
  // 只记住展开偏好，不留存会话数值。加载、离线提示和切换会话都不重置偏好。
  const [open, setOpen] = useState(initialSections);
  const id = useId();
  if (!session) return null;
  if (typeof session === "string") return <p className="pwa-session-status-note" role="status">{copy[session]}</p>;
  if (session.preparing && !mobile) return null;
  const { view, title, deviceName, cwd, worktree, providerBinding, providerModel, providerChannel, quotaSource } = session;
  const status = view.kind === "ready" ? view.status : null;
  const context = status?.context;
  const percent = context && context.tokens !== null ? context.tokens / context.window * 100 : null;
  const level = context?.level ?? null;
  const extensions = (section?: "context" | "usage" | "session") => status?.extensions.filter((entry) => entry.section === section) ?? [];
  const extensionRows = (section?: "context" | "usage" | "session", alerts?: boolean) => extensions(section)
    .filter(entry => alerts === undefined || Boolean(entry.tone) === alerts)
    .map(entry => <div className="pwa-session-status-row" key={entry.key}><dt>{entry.label}</dt><dd title={entry.text} data-tone={entry.tone}>{entry.text}</dd></div>);
  const row = (label: string, value: string) => <div className="pwa-session-status-row" key={label}><dt>{label}</dt><dd>{value}</dd></div>;
  const levelTag = level === "high" || level === "full" ? <span className="pwa-session-status-level" data-level={level}>{level === "high" ? copy.high : copy.full}</span> : null;
  const contextMeta = context ? `${context.tokens === null ? `${copy.window} ${formatStatusTokens(context.window)}` : `${formatStatusTokens(context.tokens)} / ${formatStatusTokens(context.window)}`} · ${context.auto_compact ? copy.autoCompact : copy.autoCompactOff}` : "";
  const gauge = <><ContextPie percent={percent} level={level} />{percent === null ? null : `${percent.toFixed(1)}%`}</>;
  const contextRow = context ? <div className="pwa-session-status-row pwa-session-status-context-row">
    <dt className="pwa-session-status-context-key">{copy.occupied}{levelTag}</dt>
    <dd className="pwa-session-status-percent">{gauge}</dd>
    <dd className="pwa-session-status-meta">{contextMeta}</dd>
  </div> : null;
  const groupName = providerBinding?.groupName ?? (providerBinding?.groupId ? '—' : copy.notSelected);
  const channelRows = providerBinding && <>
    {row(copy.channel, providerBinding.stale ? (mobile ? copy.expired : '—') : providerChannel ?? providerBinding.channel ?? '—')}
    {row(copy.imageAccount, providerBinding.stale ? '—' : providerBinding.imageAccount ?? copy.unbound)}
  </>;
  const sessionInfo = <>
    <div className="pwa-session-status-row pwa-session-status-stack">
      <dt className="pwa-sr-only">{copy.name}</dt>
      <dd className="pwa-session-status-name">{title}</dd>
      {deviceName ? <dd className="pwa-session-status-meta">{deviceName}</dd> : null}
    </div>
    {cwd ? <div className="pwa-session-status-row pwa-session-status-stack pwa-session-status-path"><dt>{t.actions.workingDirectory}</dt><dd><textarea className="pwa-session-info-cwd" aria-label={t.actions.workingDirectory} readOnly value={cwd} rows={1} /></dd></div> : null}
    {providerBinding && <>{row(copy.group, groupName)}{row(copy.currentModel, providerModel ?? '—')}{channelRows}</>}
    {worktree ? <div className="pwa-session-status-row pwa-session-status-stack"><dt>{copy.worktree}</dt><dd>{worktree}</dd></div> : null}
    {status?.branch ? <div className="pwa-session-status-row pwa-session-status-stack"><dt>{copy.branch}</dt><dd className="pwa-session-status-branch"><BranchGlyph /><span title={status.branch}>{status.branch}</span></dd></div> : null}
    {extensionRows("session")}
  </>;
  if (!status) return <div className="pwa-session-status-content" data-mobile={mobile || undefined}>
    <p className="pwa-session-status-note" role="status">{copy[view.kind === "ready" ? "unavailable" : view.kind]}</p>
    {mobile ? <section className="pwa-session-status-section"><h3>{copy.session}</h3><dl className="pwa-session-status-group">{sessionInfo}</dl></section> : null}
  </div>;
  const quotaGroupId = providerBinding?.stale ? null : providerBinding?.groupId;
  const quota = quotaSource && quotaGroupId && (quotaVisible || mobile) ? <ProviderQuotaSection key={JSON.stringify([quotaSource.scope, quotaGroupId])} groupId={quotaGroupId} subscribe={quotaSource.subscribe} active={quotaVisible} mobile={mobile} collapsed={!mobile && !open.group} onFillingChange={onFillingChange} /> : null;
  const cache = mobile ? copy : copy.card;
  const cost = `$${status.usage.cost.toFixed(3)}`;
  const cacheHitRows = status.usage.cache_read + status.usage.cache_write > 0 ? <>
    {status.usage.cache_hit_rate_session !== null ? row(cache.cacheHit, `${status.usage.cache_hit_rate_session.toFixed(1)}%`) : null}
    {status.usage.cache_hit_rate_latest !== null ? row(cache.cacheHitLatest, `${status.usage.cache_hit_rate_latest.toFixed(1)}%`) : null}
  </> : null;
  const usageRows = <>
    {row(copy.input, formatStatusTokens(status.usage.input))}{row(copy.output, formatStatusTokens(status.usage.output))}
    {row(cache.cacheRead, formatStatusTokens(status.usage.cache_read))}{row(cache.cacheWrite, formatStatusTokens(status.usage.cache_write))}
    {cacheHitRows}{mobile && row(copy.cost, cost)}
  </>;
  if (mobile) return <div className="pwa-session-status-content" data-mobile>
    {context || extensions("context").length ? <section className="pwa-session-status-section"><h3>{copy.context}</h3><dl className="pwa-session-status-group">{contextRow}{extensionRows("context")}</dl></section> : null}
    <section className="pwa-session-status-section"><h3>{copy.usage}</h3><dl className="pwa-session-status-group">{usageRows}{extensionRows("usage")}</dl><p className="pwa-session-status-note">{copy.usageNote}</p></section>
    {extensions().length ? <section className="pwa-session-status-section" aria-label={copy.otherStatus}><dl className="pwa-session-status-group">{extensionRows()}</dl></section> : null}
    <section className="pwa-session-status-section"><h3>{copy.session}</h3><dl className="pwa-session-status-group">{sessionInfo}</dl></section>
    {quota}
  </div>;
  const toggle = (key: keyof typeof open, summary: ReactNode) => <h3 className="pwa-status-heading">
    <button type="button" className="pwa-status-toggle" aria-expanded={open[key]} aria-controls={`${id}-${key}`}
      onClick={() => setOpen(current => ({ ...current, [key]: !current[key] }))}>
      <ChevronRight aria-hidden="true" />
      <span>{copy[key]}</span>{key === "context" && levelTag}{summary}
    </button>
  </h3>;
  const alerts = (key: "context" | "usage") => {
    const rows = extensionRows(key, true);
    return rows.length ? <dl className="pwa-status-detail">{rows}</dl> : null;
  };
  return <div className="pwa-session-status-content">
    {context || extensions("context").length ? <section className="pwa-session-status-block">
      {toggle("context", context && <span className="pwa-session-status-percent">{gauge}</span>)}
      {alerts("context")}
      <StatusFold id={`${id}-context`} open={open.context}>
        <div className="pwa-status-detail">
          {context && <p className="pwa-session-status-meta">{contextMeta}</p>}
          <dl>{extensionRows("context", false)}</dl>
        </div>
      </StatusFold>
    </section> : null}
    <section className="pwa-session-status-block">
      {toggle("usage", <span className="pwa-status-cost"><span className="pwa-sr-only">{copy.cost} </span>{cost}</span>)}
      {alerts("usage")}
      <StatusFold id={`${id}-usage`} open={open.usage}>
        <dl className="pwa-status-detail">{usageRows}{extensionRows("usage", false)}</dl>
      </StatusFold>
    </section>
    {extensions().length ? <div className="pwa-session-status-block"><dl className="pwa-session-status-list">{extensionRows()}</dl></div> : null}
    {providerBinding && <section className="pwa-session-status-block">
      {toggle("group", <span className="pwa-status-group-name" title={groupName}>{groupName}</span>)}
      <div className="pwa-status-detail">
        <dl>{row(copy.card.model, providerModel ?? '—')}</dl>
        {providerBinding.stale && <p className="pwa-status-expired" data-tone="error">{copy.card.expired}</p>}
        <div id={`${id}-group`}>
          <StatusFold open={open.group}><dl className="pwa-status-channels">{channelRows}</dl></StatusFold>
          {quota}
        </div>
      </div>
    </section>}
    {status.branch || extensions("session").length ? <div className="pwa-session-status-block">
      {status.branch ? <div className="pwa-session-status-row pwa-session-status-branch-row"><span className="pwa-sr-only">{copy.branch}</span><BranchGlyph /><span className="pwa-session-status-branch-text" title={status.branch}>{status.branch}</span></div> : null}
      {extensions("session").length ? <dl className="pwa-session-status-list">{extensionRows("session")}</dl> : null}
    </div> : null}
  </div>;
}
