import type { ProviderBinding } from "@pi-deck/protocol/control";
import type { SessionStatus } from "@pi-deck/protocol/session";
import { GitBranch } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { StatusFold } from "./status-fold";
import { useWorkspaceTimelineEntry } from "./use-timeline-enter-fade";
import type { SessionStatusView } from "@/lib/pwa/session-status";
import type { TimelineSessionDetails } from "@/lib/pwa/timeline-store";
import { useI18n } from "@/lib/i18n";
import { presenceProps, usePresence } from "./use-presence";
import { ProviderQuotaSection } from "./provider-quota-section";
import { useProviderQuotaCardVisibility, type ProviderQuotaSource } from "./provider-quota";

export type SessionStatusProps = {
  view: SessionStatusView; saved?: TimelineSessionDetails; notice?: StatusCardNotice; preparing?: boolean;
  title: string; deviceName?: string | null; cwd?: string | null; worktree?: string;
  providerBinding?: ProviderBinding; providerModel?: string; providerChannel?: string; quotaSource?: ProviderQuotaSource;
  identity?: string; preview?: { model?: string; thinking?: string };
};

export type StatusCardNotice = "unselected" | "newSession" | "offline" | "disconnected" | "unavailable";
export type StatusCardMotion = { ref: RefObject<HTMLDivElement | null>; switching: boolean; generation: number; offlineKey: string | null };

export function SessionStatusCard({ status, motion, yielding = false }: { status?: SessionStatusProps | StatusCardNotice; motion?: StatusCardMotion; yielding?: boolean }) {
  const { t } = useI18n();
  const presence = usePresence(status && !yielding ? true : null, Object.is, { exit: yielding ? "--pwa-duration-sidebar" : "--pwa-duration-fade" });
  const [surface, setSurface] = useState<HTMLElement | null>(null);
  const localRef = useRef<HTMLDivElement>(null);
  const content = motion?.ref ?? localRef;
  const entry = useWorkspaceTimelineEntry(motion?.generation ?? 0, motion?.offlineKey ?? undefined);
  const [filling, setFilling] = useState(false);
  const session = typeof status === "object" ? status : undefined;
  const kind = session?.view.kind;
  const identity = session ? session.identity ?? motion?.generation ?? session.title : null;
  const sizing = useRef<{ identity: typeof identity; wasReady: boolean; retained: boolean; manual: boolean }>({ identity, wasReady: false, retained: false, manual: false });
  const quotaVisible = useProviderQuotaCardVisibility(surface, Boolean(session?.quotaSource));

  // 与正文共享代次，但独立消费入场：空的加载状态不占用新数值的淡入。
  useLayoutEffect(() => {
    if (content.current && !motion?.switching && kind && kind !== "loading") entry.start(content.current);
  }, [content, motion?.switching, kind, entry]);

  useLayoutEffect(() => {
    const state = sizing.current;
    if (state.identity !== identity) Object.assign(state, { identity, wasReady: false, retained: false, manual: false });
    if (state.wasReady && kind && kind !== "ready") state.retained = true;
    state.wasReady = kind === "ready";
  }, [identity, kind]);

  // 内层按内容自然排版，只有同一会话从实时状态回落时才保留已测高度。
  useLayoutEffect(() => {
    const body = content.current;
    const box = body?.parentElement;
    if (!surface || !body || !box || !status) return;
    const observer = new ResizeObserver(([entry]) => {
      const state = sizing.current;
      const height = entry.borderBoxSize[0].blockSize;
      const folding = body.getAnimations({ subtree: true }).some(animation =>
        animation instanceof CSSTransition && animation.transitionProperty === "grid-template-rows");
      if (kind === "ready" && !filling) state.retained = false;
      if (!state.manual && !folding && state.retained && height < box.getBoundingClientRect().height) return;
      box.style.transitionProperty = folding || state.manual ? "none" : "";
      state.manual = false;
      box.style.height = `${height}px`;
    });
    observer.observe(body, { box: "border-box" });
    return () => observer.disconnect();
  }, [surface, content, status, kind, filling]);

  if (!presence.rendered) return null;
  return <aside ref={setSurface} className="pwa-session-status-card pwa-presence" aria-label={t.sessionStatus.title}
    aria-busy={kind === "loading" || undefined} {...presenceProps(presence)}>
    <div className="pwa-status-size">
      <div ref={content} className="pwa-status-body">
        <SessionStatusContent status={status} quotaVisible={quotaVisible} onFillingChange={setFilling} onToggle={() => {
          sizing.current.retained = false;
          sizing.current.manual = true;
        }} />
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

export function sessionContextGauge(session?: SessionStatusProps) {
  const context = session?.view.kind === "ready" ? session.view.status.context : session?.saved?.lastStatus?.context;
  const percent = context && context.tokens !== null ? context.tokens / context.window * 100 : null;
  return { context, percent, level: percent === null ? null : context?.level ?? null, label: percent === null ? undefined : `${percent.toFixed(1)}%` };
}

/** 占用饼图：细外框加扇形，与数值同号；占用未知时只留虚线外框。 */
export function ContextPie({ percent, level }: Pick<ReturnType<typeof sessionContextGauge>, "percent" | "level">) {
  const filled = percent === null ? null : Math.max(0, Math.min(100, percent));
  return <svg className="pwa-session-status-pie" viewBox="0 0 24 24" data-level={level ?? "unknown"} aria-hidden="true">
    <circle className="pwa-session-status-pie-track" cx="12" cy="12" r="10" pathLength={100} />
    {filled === null ? null : <circle className="pwa-session-status-pie-fill" cx="12" cy="12" r="5" pathLength={100} strokeDasharray={`${filled} 100`} />}
  </svg>;
}

const initialSections = { context: true, usage: false, model: true };
type StatusSection = keyof typeof initialSections;
type StatusContentProps = {
  status?: SessionStatusProps | StatusCardNotice;
  quotaVisible?: boolean;
  onFillingChange?: (filling: boolean) => void;
  onToggle?: () => void;
};

function statusValues(session: SessionStatusProps) {
  const { view, saved, preview } = session;
  const status = view.kind === "ready" ? view.status : null;
  // 历史只展示记录值，不继承在线绑定、额度或扩展状态。
  const recorded = status ? undefined : saved?.lastStatus;
  return {
    status,
    providerBinding: status ? session.providerBinding : undefined,
    providerChannel: status ? session.providerChannel : undefined,
    quotaSource: status ? session.quotaSource : undefined,
    model: status ? status.model?.name ?? status.model?.id ?? session.providerModel : saved?.model ?? preview?.model,
    thinking: status ? status.thinking_level : saved?.thinking ?? preview?.thinking,
    usage: status ? status.usage : recorded?.usage,
    branch: status ? status.branch : recorded?.branch,
    updatedAt: view.kind === "ready" ? view.updatedAt : recorded?.updatedAt,
  };
}

function StatusConfirmation({ updatedAt }: { updatedAt?: number }) {
  const { locale } = useI18n();
  if (updatedAt === undefined) return null;
  const date = new Date(updatedAt);
  if (!Number.isFinite(date.getTime())) return null;
  const day = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(date);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...(locale === "zh-CN" && { hourCycle: "h23", hour: "2-digit" }) }).format(date);
  return <p className="pwa-session-status-time"><time dateTime={date.toISOString()}>{day} {time}</time></p>;
}

function StatusRow({ label, value, tone }: { label: string; value?: string | null; tone?: string }) {
  if (!value) return null;
  return <div className="pwa-session-status-row"><dt>{label}</dt><dd data-tone={tone}>{value}</dd></div>;
}

function StatusUsageRows({ usage }: { usage?: SessionStatus["usage"] }) {
  const { t: { sessionStatus: copy } } = useI18n();
  if (!usage) return null;
  const cached = usage.cache_read + usage.cache_write > 0;
  return <>
    <StatusRow label={copy.input} value={formatStatusTokens(usage.input)} />
    <StatusRow label={copy.output} value={formatStatusTokens(usage.output)} />
    <StatusRow label={copy.cacheRead} value={formatStatusTokens(usage.cache_read)} />
    <StatusRow label={copy.cacheWrite} value={formatStatusTokens(usage.cache_write)} />
    {cached && usage.cache_hit_rate_session !== null ? <StatusRow label={copy.cacheHit} value={`${usage.cache_hit_rate_session.toFixed(1)}%`} /> : null}
    {cached && usage.cache_hit_rate_latest !== null ? <StatusRow label={copy.cacheHitLatest} value={`${usage.cache_hit_rate_latest.toFixed(1)}%`} /> : null}
  </>;
}

export function SessionStatusContent({ status: session, quotaVisible = true, onFillingChange, onToggle }: StatusContentProps) {
  const { t } = useI18n();
  const copy = t.sessionStatus;
  // 只记住展开偏好，不留存会话数值。
  const [open, setOpen] = useState(initialSections);
  const id = useId();
  if (!session || typeof session === "string") return null;
  const { status, providerBinding, providerChannel, quotaSource, model, thinking, usage, branch, updatedAt } = statusValues(session);
  const { context, percent, level, label } = sessionContextGauge(session);
  const extensions = (section?: "context" | "usage" | "session", alerts?: boolean) => (status?.extensions ?? [])
    .filter(entry => entry.section === section && (alerts === undefined || Boolean(entry.tone) === alerts))
    .map(entry => <StatusRow key={entry.key} label={entry.label} value={entry.text} tone={entry.tone} />);
  const toggle = (key: StatusSection, summary?: ReactNode) => <h3 className="pwa-status-heading">
    <button type="button" className="pwa-status-toggle" aria-expanded={open[key]} aria-controls={`${id}-${key}`} onClick={() => {
      onToggle?.();
      setOpen(current => ({ ...current, [key]: !current[key] }));
    }}><span>{copy[key]}</span>{summary}</button>
  </h3>;
  const alerts = (key: "context" | "usage" | "session") => {
    const rows = extensions(key, true);
    return rows.length ? <dl className="pwa-status-alerts">{rows}</dl> : null;
  };
  const levelTag = level === "high" || level === "full" ? <span className="pwa-session-status-level" data-level={level}>{copy[level]}</span> : null;
  const contextMeta = context ? `${context.tokens === null ? `${copy.window} ${formatStatusTokens(context.window)}` : `${formatStatusTokens(context.tokens)} / ${formatStatusTokens(context.window)}`} · ${context.auto_compact ? copy.autoCompact : copy.autoCompactOff}` : "";
  const modelRows = <dl>
    <StatusRow label={t.commands.thinkingLevel} value={thinking} />
    <StatusRow label={copy.group} value={providerBinding?.groupName} />
    {!providerBinding?.stale ? <>
      <StatusRow label={copy.channel} value={providerBinding ? providerChannel ?? providerBinding.channel : undefined} />
      <StatusRow label={copy.imageAccount} value={providerBinding?.imageAccount} />
    </> : null}
    {extensions("session", false)}
  </dl>;
  const quotaGroupId = !providerBinding?.stale ? providerBinding?.groupId : undefined;
  const modelId = `${id}-model`;
  const independent = extensions();
  const showContext = context || extensions("context").length > 0;
  const showUsage = usage || extensions("usage").length > 0;
  const showModel = model || thinking || providerBinding || extensions("session").length > 0;
  const missing = !status && !showContext && !showUsage && !showModel && !branch && updatedAt === undefined;
  return <div className="pwa-session-status-content">
    {showContext ? <section className="pwa-session-status-block">
      {toggle("context", <><span className="pwa-session-status-percent"><ContextPie percent={percent} level={level} />{label}</span>{levelTag}</>)}
      {alerts("context")}
      <StatusFold id={`${id}-context`} open={open.context}>
        {context && <p className="pwa-session-status-meta">{contextMeta}</p>}
        <dl>{extensions("context", false)}</dl>
      </StatusFold>
    </section> : null}
    {showUsage ? <section className="pwa-session-status-block">
      {toggle("usage", usage ? <span className="pwa-status-summary"><span className="pwa-sr-only">{copy.cost} </span>${usage.cost.toFixed(3)}</span> : null)}
      {alerts("usage")}
      <StatusFold id={`${id}-usage`} open={open.usage}>
        <dl><StatusUsageRows usage={usage} />{extensions("usage", false)}</dl>
      </StatusFold>
    </section> : null}
    {showModel ? <section className="pwa-session-status-block">
      {toggle("model", model ? <span className="pwa-status-summary pwa-status-model">{model}</span> : null)}
      {alerts("session")}
      {providerBinding?.stale ? <p className="pwa-status-alerts" data-tone="error">{copy.expired}</p> : null}
      {quotaSource && quotaGroupId ? <ProviderQuotaSection key={JSON.stringify([quotaSource.scope, quotaGroupId])} groupId={quotaGroupId}
        subscribe={quotaSource.subscribe} active={quotaVisible} collapsed={!open.model} disclosureId={modelId} onFillingChange={onFillingChange}>
        {modelRows}
      </ProviderQuotaSection> : <StatusFold id={modelId} open={open.model}>{modelRows}</StatusFold>}
    </section> : null}
    {missing && (session.title || session.deviceName) ? <div className="pwa-session-status-known">
      {session.title && <strong className="pwa-session-status-name">{session.title}</strong>}
      {session.deviceName && <p className="pwa-session-status-meta">{session.deviceName}</p>}
    </div> : null}
    {independent.length ? <dl className="pwa-session-status-static" aria-label={copy.otherStatus}>{independent}</dl> : null}
    {branch ? <div className="pwa-session-status-static pwa-session-status-branch-row">
      <span className="pwa-sr-only">{copy.branch}</span><GitBranch aria-hidden="true" className="pwa-session-status-branch-icon" /><span>{branch}</span>
    </div> : null}
    <StatusConfirmation updatedAt={updatedAt} />
  </div>;
}
