import type { ProviderBinding } from "@pi-deck/protocol/control";
import type { SessionStatus } from "@pi-deck/protocol/session";
import { GitBranch } from "lucide-react";
import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { StatusFold } from "./status-fold";
import { StatusName } from "./status-name";
import { useWorkspaceTimelineEntry } from "./use-timeline-enter-fade";
import type { SessionStatusView } from "@/lib/pwa/session-status";
import type { TimelineSessionDetails } from "@/lib/pwa/timeline-store";
import { useI18n } from "@/lib/i18n";
import { presenceProps, usePresence } from "./use-presence";
import { ProviderQuotaSection } from "./provider-quota-section";
import type { QuotaChange, QuotaScope, QuotaSnapshot, SavedExtension } from "@/lib/pwa/display-snapshot";
import { useProviderQuota, useProviderQuotaCardVisibility, type ProviderQuotaSource, type ProviderQuotaView, type QuotaInput } from "./provider-quota";

export type SessionStatusProps = {
  view: SessionStatusView; saved?: TimelineSessionDetails;
  confirmedConfig?: Pick<TimelineSessionDetails, 'model' | 'thinking'>;
  title: string; deviceName?: string | null;
  providerBinding?: ProviderBinding; providerModel?: string; providerChannel?: string; quotaSource?: ProviderQuotaSource;
  identity?: string;
  quotaHistory?: QuotaSnapshot;
  quotaOwner?: string;
  quotaScope?: QuotaScope;
  onQuota?: (changes: readonly QuotaChange[]) => void;
  preview?: { model?: string; thinking?: string; groupName?: string; channel?: string; imageAccount?: string; branch?: string; quotaGroupId?: string };
};
export type StatusCardMotion = { ref: RefObject<HTMLDivElement | null>; switching: boolean; generation: number; offlineKey: string | null };

export function SessionStatusCard({ status, reserveEmpty = false, motion, yielding = false, disclosure, quota, onVisibleChange }: {
  status?: SessionStatusProps; reserveEmpty?: boolean; motion?: StatusCardMotion; yielding?: boolean; disclosure?: StatusDisclosure;
  quota?: ProviderQuotaView; onVisibleChange?: (visible: boolean) => void;
}) {
  const { t } = useI18n();
  const presence = usePresence((status || reserveEmpty) && !yielding ? true : null, Object.is, { exit: yielding ? "--pwa-duration-sidebar" : "--pwa-duration-fade" });
  const [surface, setSurface] = useState<HTMLElement | null>(null);
  const localRef = useRef<HTMLDivElement>(null);
  const content = motion?.ref ?? localRef;
  const entry = useWorkspaceTimelineEntry(motion?.generation ?? 0, motion?.offlineKey ?? undefined);
  const [filling, setFilling] = useState(false);
  const session = status;
  const source = statusSource(session);
  const kind = session?.view.kind;
  const identity = session ? session.identity ?? motion?.generation ?? session.title : null;
  const sizing = useRef({ identity, wasReady: false, retained: false, manual: false, presented: false, handoff: false });
  const quotaVisible = useProviderQuotaCardVisibility(surface, !presence.leaving && !yielding && Boolean(session));
  useLayoutEffect(() => { onVisibleChange?.(quotaVisible); }, [onVisibleChange, quotaVisible]);
  const previousSource = useRef(source);
  const handoffGeneration = useRef<number>(null);

  // 预览已占据同一位置：正式数据只展开新增行，不让原有内容再次整体淡入。
  useLayoutEffect(() => {
    if (previousSource.current === "preview" && source === "ready") handoffGeneration.current = entry.generation;
    previousSource.current = source;
    if (content.current && !motion?.switching && kind && kind !== "loading" && source !== "preview"
      && handoffGeneration.current !== entry.generation) entry.start(content.current);
  }, [content, motion?.switching, kind, source, entry]);

  useLayoutEffect(() => {
    const state = sizing.current;
    if (state.identity !== identity) Object.assign(state, { identity, wasReady: false, retained: false, manual: false, handoff: state.presented, presented: false });
    if (state.wasReady && kind && kind !== "ready") state.retained = true;
    state.wasReady = kind === "ready";
  }, [identity, kind]);

  // 在线切换时立即清掉来源数据；目标还没有可量取的内容时，暂不收缩外壳。
  const waitingForContent = kind === "loading" && !session?.preview && !session?.saved;
  useLayoutEffect(() => {
    const body = content.current;
    const box = body?.parentElement;
    if (!surface || !body || !box || presence.leaving) return;
    const observer = new ResizeObserver(([entry]) => {
      const state = sizing.current;
      // 首次无缓存仍按空内容测量；只有确实展示过内容的重连或换目标交接才保留外壳高度。
      if (waitingForContent && (state.retained || state.handoff)) return;
      const height = entry.borderBoxSize[0].blockSize;
      if (body.querySelector(".pwa-session-status-content > *") && getComputedStyle(surface).visibility === "visible") state.presented = true;
      state.handoff = false;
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
  }, [surface, content, kind, identity, presence.leaving, filling, waitingForContent]);

  if (!presence.rendered) return null;
  return <aside ref={setSurface} className="pwa-session-status-card pwa-presence" aria-label={t.sessionStatus.title}
    aria-busy={kind === "loading" && source !== "preview" || undefined} {...presenceProps(presence)}>
    <div className="pwa-status-size">
      <div ref={content} className="pwa-status-body">
        <SessionStatusContent status={session} disclosure={disclosure} quota={quota} quotaVisible={quotaVisible} onFillingChange={setFilling} onToggle={() => {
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
  return contextGauge(statusValues(session).context);
}

function contextGauge(context: SessionStatus["context"] | undefined) {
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
export type StatusDisclosure = { open: typeof initialSections; toggle: (key: StatusSection) => void };

export function useStatusDisclosure(): StatusDisclosure {
  const [open, setOpen] = useState(initialSections);
  const toggle = useCallback((key: StatusSection) => setOpen(current => ({ ...current, [key]: !current[key] })), []);
  return { open, toggle };
}

type StatusContentProps = {
  status?: SessionStatusProps;
  disclosure?: StatusDisclosure;
  quota?: ProviderQuotaView;
  quotaVisible?: boolean;
  onFillingChange?: (filling: boolean) => void;
  onToggle?: () => void;
};

function statusSource(session?: SessionStatusProps) {
  return session?.view.kind === "ready" ? "ready" : session?.preview ? "preview" : "saved";
}

export type StatusValues = Omit<NonNullable<SessionStatusProps["preview"]>, "branch"> & {
  context?: SessionStatus["context"];
  usage?: SessionStatus["usage"];
  branch?: SessionStatus["branch"];
  extensions?: readonly (SavedExtension & { key?: string })[];
  updatedAt?: number;
  stale?: boolean;
  quotaSource?: ProviderQuotaSource;
};

function bindingValues(binding?: ProviderBinding, channel?: string) {
  const valid = binding?.groupId && !binding.stale ? binding : undefined;
  return {
    groupName: binding?.groupId ? binding.groupName : undefined,
    stale: binding?.stale,
    channel: valid?.channel ? channel ?? valid.channel : undefined,
    imageAccount: valid?.imageAccount,
    quotaGroupId: valid?.groupId ?? undefined,
  };
}

export function statusValues(session?: SessionStatusProps): StatusValues {
  if (!session) return {};
  const { view, saved, preview, providerBinding, providerChannel, providerModel, quotaSource } = session;
  if (view.kind === "ready") {
    const { status, updatedAt } = view;
    return {
      model: session.confirmedConfig ? session.confirmedConfig.model : status.model?.name ?? status.model?.id ?? providerModel,
      thinking: session.confirmedConfig ? session.confirmedConfig.thinking : status.thinking_level,
      ...bindingValues(providerBinding, providerChannel), quotaSource,
      context: status.context, usage: status.usage, extensions: status.extensions,
      branch: status.branch, updatedAt,
    };
  }
  if (preview) return { ...preview, quotaSource };
  // 配置确认可能先于状态帧；仅实际绑定与在线授权范围一致时才能订阅，历史绑定本身不授予权限。
  const recorded = saved?.lastStatus;
  const confirmed = providerBinding?.groupId && !providerBinding.stale && providerBinding.groupId === session.quotaScope?.groupId
    ? providerBinding : undefined;
  return {
    ...bindingValues(confirmed ?? saved?.modelDisplay?.binding, providerChannel),
    quotaSource: confirmed ? quotaSource : undefined,
    model: saved?.model, thinking: saved?.thinking, context: recorded?.context,
    usage: recorded?.usage, branch: recorded?.branch, updatedAt: recorded?.updatedAt, extensions: recorded?.extensions,
  };
}

export function statusQuotaInput(session?: SessionStatusProps): QuotaInput {
  if (!session) return {};
  const { quotaGroupId, quotaSource, stale } = statusValues(session);
  const { quotaScope: scope, quotaHistory, quotaOwner, identity, onQuota } = session;
  const preview = statusSource(session) === "preview";
  const saved = preview ? undefined : session.saved;
  const history = quotaHistory ?? saved?.quotaSnapshot;
  const groupId = quotaGroupId ?? (preview ? history?.groupId : undefined);
  if (!groupId || stale || (scope && scope.groupId !== groupId)) return {};
  const projectId = scope?.projectId ?? saved?.modelDisplay?.projectId;
  const readable = history?.groupId === groupId && (!projectId || history.projectId === projectId);
  return {
    owner: quotaOwner ?? identity ?? quotaSource?.scope, groupId, scope, onQuota, history: readable ? history : undefined,
    invalidated: saved?.displayMeta?.quotaInvalidated,
    // 预览加载期间只有缓存键，即使控制连接已就绪也不能据此发起查询。
    source: quotaGroupId ? quotaSource : undefined,
  };
}

export function hasStatusContent(session: SessionStatusProps | undefined, quota: ProviderQuotaView): boolean {
  if (!session) return false;
  const { context, usage, model, thinking, groupName, channel, imageAccount, stale, branch, extensions, updatedAt } = statusValues(session);
  return Boolean(context || usage || model || thinking || groupName || channel || imageAccount || stale || branch
    || extensions?.length || updatedAt !== undefined || quota.rows.length || quota.error);
}

function StatusConfirmation({ date, arriving }: { date: Date; arriving: boolean }) {
  const { locale } = useI18n();
  const day = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(date);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...(locale === "zh-CN" && { hourCycle: "h23", hour: "2-digit" }) }).format(date);
  return <StatusFold open arriving={arriving}><p className="pwa-session-status-time"><time dateTime={date.toISOString()}>{day} {time}</time></p></StatusFold>;
}

function StatusFooter({ branch, updatedAt, arriving }: Pick<StatusValues, "branch" | "updatedAt"> & { arriving: boolean }) {
  const { t } = useI18n();
  const date = updatedAt === undefined ? undefined : new Date(updatedAt);
  const confirmation = date && Number.isFinite(date.getTime()) ? <StatusConfirmation date={date} arriving={arriving} /> : null;
  if (!branch && !confirmation) return null;
  return <div className="pwa-session-status-footer">
    {branch ? <div className="pwa-session-status-branch-row">
      <span className="pwa-sr-only">{t.sessionStatus.branch}</span><GitBranch aria-hidden="true" className="pwa-session-status-branch-icon" /><StatusName value={branch} middle />
    </div> : null}
    {confirmation}
  </div>;
}

function StatusRow({ label, value, tone, name }: { label: string; value?: string | null; tone?: string; name?: boolean }) {
  if (!value) return null;
  return <div className="pwa-session-status-row" data-name={name || undefined}><dt>{label}</dt><dd data-tone={tone}>{name ? <StatusName value={value} /> : value}</dd></div>;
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

export function SessionStatusContent(props: StatusContentProps) {
  return props.quota ? <StatusDetails {...props} quota={props.quota} /> : <StandaloneStatusContent {...props} />;
}

function StandaloneStatusContent(props: StatusContentProps) {
  const quota = useProviderQuota(statusQuotaInput(props.status), props.quotaVisible ?? true);
  return <StatusDetails {...props} quota={quota} />;
}

function StatusDetails({ status: session, quota, quotaVisible = true, onFillingChange, onToggle, disclosure }: StatusContentProps & { quota: ProviderQuotaView }) {
  const localDisclosure = useStatusDisclosure();
  const { open, toggle } = disclosure ?? localDisclosure;
  const { t } = useI18n();
  const copy = t.sessionStatus;
  const id = useId();
  const source = statusSource(session);
  const [arrival, setArrival] = useState({ source, arriving: false });
  if (arrival.source !== source) setArrival({ source, arriving: arrival.source === "preview" && source === "ready" });
  if (!session) return null;
  const { model, thinking, groupName, channel, imageAccount, stale, usage, branch, updatedAt, extensions: entries, context } = statusValues(session);
  const { percent, level, label } = contextGauge(context);
  const extensions = (section?: "context" | "usage" | "session", alerts?: boolean) => (entries ?? [])
    .filter(entry => entry.section === section && (alerts === undefined || Boolean(entry.tone) === alerts))
    .map((entry, index) => <StatusRow key={entry.key ?? index} label={entry.label} value={entry.text} tone={entry.tone} />);
  const heading = (key: StatusSection, summary?: ReactNode, name?: string) => <h3 className="pwa-status-heading" data-model={name ? "" : undefined}>
    <button type="button" className="pwa-status-toggle" aria-expanded={open[key]} aria-controls={`${id}-${key}`}
      aria-labelledby={name ? `${id}-model-label ${id}-model-name` : undefined} onClick={() => {
        onToggle?.();
        toggle(key);
      }}><span className="pwa-status-toggle-label" id={name ? `${id}-model-label` : undefined}>{copy[key]}</span>{summary}</button>
    {name ? <StatusName id={`${id}-model-name`} className="pwa-status-summary pwa-status-model" value={name} /> : null}
  </h3>;
  const alerts = (key: "context" | "usage" | "session") => {
    const rows = extensions(key, true);
    return rows.length ? <dl className="pwa-status-alerts">{rows}</dl> : null;
  };
  const levelTag = level === "high" || level === "full" ? <span className="pwa-session-status-level" data-level={level}>{copy[level]}</span> : null;
  const contextMeta = context ? `${context.tokens === null ? `${copy.window} ${formatStatusTokens(context.window)}` : `${formatStatusTokens(context.tokens)} / ${formatStatusTokens(context.window)}`} · ${context.auto_compact ? copy.autoCompact : copy.autoCompactOff}` : "";
  const modelRows = <dl>
    <StatusRow label={t.commands.thinkingLevel} value={thinking} />
    <StatusRow label={copy.group} value={groupName} name />
    <StatusRow label={copy.channel} value={channel} name />
    <StatusRow label={copy.imageAccount} value={imageAccount} name />
    {extensions("session", false)}
  </dl>;
  const modelId = `${id}-model`;
  const independent = extensions();
  const showContext = context || extensions("context").length > 0;
  const showUsage = usage || extensions("usage").length > 0;
  const showQuota = quota.rows.length > 0 || quota.initial || quota.error || quota.filling;
  const showModel = model || thinking || groupName || channel || imageAccount || stale || showQuota || extensions("session").length > 0;
  return <div className="pwa-session-status-content">
    {showContext ? <section className="pwa-session-status-block"><StatusFold open arriving={arrival.arriving}>
      {heading("context", <><span className="pwa-session-status-percent"><ContextPie percent={percent} level={level} />{label}</span>{levelTag}</>)}
      {alerts("context")}
      <StatusFold id={`${id}-context`} open={open.context}>
        {context && <p className="pwa-session-status-meta">{contextMeta}</p>}
        <dl>{extensions("context", false)}</dl>
      </StatusFold>
    </StatusFold></section> : null}
    {showUsage ? <section className="pwa-session-status-block"><StatusFold open arriving={arrival.arriving}>
      {heading("usage", usage ? <span className="pwa-status-summary"><span className="pwa-sr-only">{copy.cost} </span>${usage.cost.toFixed(3)}</span> : null)}
      {alerts("usage")}
      <StatusFold id={`${id}-usage`} open={open.usage}>
        <dl><StatusUsageRows usage={usage} />{extensions("usage", false)}</dl>
      </StatusFold>
    </StatusFold></section> : null}
    {showModel ? <section className="pwa-session-status-block" data-status-group="model">
      {heading("model", undefined, model)}
      {alerts("session")}
      {stale ? <p className="pwa-status-alerts" data-tone="error">{copy.expired}</p> : null}
      {showQuota ? <ProviderQuotaSection quota={quota} active={quotaVisible} collapsed={!open.model} disclosureId={modelId} onFillingChange={onFillingChange}>
        {modelRows}
      </ProviderQuotaSection> : <StatusFold id={modelId} open={open.model}>{modelRows}</StatusFold>}
    </section> : null}
    {independent.length || branch || updatedAt !== undefined && Number.isFinite(updatedAt) ? <div className="pwa-session-status-environment">
      {independent.length ? <dl className="pwa-session-status-static" aria-label={copy.otherStatus}>{independent}</dl> : null}
      <StatusFooter branch={branch} updatedAt={updatedAt} arriving={arrival.arriving} />
    </div> : null}
  </div>;
}
