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
import { useProviderQuotaCardVisibility, type ProviderQuotaSource } from "./provider-quota";

export type SessionStatusProps = {
  view: SessionStatusView; saved?: TimelineSessionDetails;
  title: string; deviceName?: string | null;
  providerBinding?: ProviderBinding; providerModel?: string; providerChannel?: string; quotaSource?: ProviderQuotaSource;
  identity?: string;
  preview?: { model?: string; thinking?: string; groupName?: string; channel?: string; imageAccount?: string; branch?: string; quotaGroupId?: string };
};
export type StatusCardMotion = { ref: RefObject<HTMLDivElement | null>; switching: boolean; generation: number; offlineKey: string | null };

export function SessionStatusCard({ status, reserveEmpty = false, motion, yielding = false, disclosure }: {
  status?: SessionStatusProps; reserveEmpty?: boolean; motion?: StatusCardMotion; yielding?: boolean; disclosure?: StatusDisclosure;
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
  const sizing = useRef<{ identity: typeof identity; wasReady: boolean; retained: boolean; manual: boolean }>({ identity, wasReady: false, retained: false, manual: false });
  const quotaVisible = useProviderQuotaCardVisibility(surface, !presence.leaving && Boolean(session?.quotaSource));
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
    if (state.identity !== identity) Object.assign(state, { identity, wasReady: false, retained: false, manual: false });
    if (state.wasReady && kind && kind !== "ready") state.retained = true;
    state.wasReady = kind === "ready";
  }, [identity, kind]);

  // 在线切换时立即清掉来源数据；目标还没有可量取的内容时，暂不收缩外壳。
  const waitingForContent = kind === "loading" && !session?.preview && !session?.saved;
  useLayoutEffect(() => {
    const body = content.current;
    const box = body?.parentElement;
    if (!surface || !body || !box || presence.leaving || waitingForContent) return;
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
  }, [surface, content, kind, identity, presence.leaving, filling, waitingForContent]);

  if (!presence.rendered) return null;
  return <aside ref={setSurface} className="pwa-session-status-card pwa-presence" aria-label={t.sessionStatus.title}
    aria-busy={kind === "loading" && source !== "preview" || undefined} {...presenceProps(presence)}>
    <div className="pwa-status-size">
      <div ref={content} className="pwa-status-body">
        <SessionStatusContent status={session} disclosure={disclosure} quotaVisible={quotaVisible} onFillingChange={setFilling} onToggle={() => {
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
  quotaVisible?: boolean;
  onFillingChange?: (filling: boolean) => void;
  onToggle?: () => void;
};

function statusSource(session?: SessionStatusProps) {
  return session?.view.kind === "ready" ? "ready" : session?.preview ? "preview" : "saved";
}

type StatusValues = Omit<NonNullable<SessionStatusProps["preview"]>, "branch"> & {
  context?: SessionStatus["context"];
  usage?: SessionStatus["usage"];
  branch?: SessionStatus["branch"];
  extensions?: SessionStatus["extensions"];
  updatedAt?: number;
  stale?: boolean;
  quotaSource?: ProviderQuotaSource;
};

function statusValues(session?: SessionStatusProps): StatusValues {
  if (!session) return {};
  const { view, saved, preview, providerBinding, providerChannel, providerModel, quotaSource } = session;
  if (view.kind === "ready") {
    const { status, updatedAt } = view;
    return {
      model: status.model?.name ?? status.model?.id ?? providerModel,
      thinking: status.thinking_level,
      groupName: providerBinding?.groupName,
      ...(providerBinding && !providerBinding.stale ? {
        channel: providerChannel ?? providerBinding.channel,
        imageAccount: providerBinding.imageAccount,
        quotaGroupId: providerBinding.groupId ?? undefined,
        quotaSource,
      } : {}),
      stale: providerBinding?.stale, context: status.context, usage: status.usage, extensions: status.extensions,
      branch: status.branch, updatedAt,
    };
  }
  if (preview) return { ...preview, quotaSource };
  // 历史只展示记录值，不继承在线绑定、额度或扩展状态。
  const recorded = saved?.lastStatus;
  return {
    model: saved?.model, thinking: saved?.thinking, context: recorded?.context,
    usage: recorded?.usage, branch: recorded?.branch, updatedAt: recorded?.updatedAt,
  };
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
  return props.disclosure ? <StatusDetails {...props} disclosure={props.disclosure} /> : <StandaloneStatusContent {...props} />;
}

function StandaloneStatusContent(props: StatusContentProps) {
  const disclosure = useStatusDisclosure();
  return <StatusDetails {...props} disclosure={disclosure} />;
}

function StatusDetails({ status: session, quotaVisible = true, onFillingChange, onToggle, disclosure }: StatusContentProps & { disclosure: StatusDisclosure }) {
  const { t } = useI18n();
  const copy = t.sessionStatus;
  const id = useId();
  const source = statusSource(session);
  const [arrival, setArrival] = useState({ source, arriving: false });
  if (arrival.source !== source) setArrival({ source, arriving: arrival.source === "preview" && source === "ready" });
  if (!session) return null;
  const { quotaSource, model, thinking, groupName, channel, imageAccount, quotaGroupId, stale, usage, branch, updatedAt, extensions: entries, context } = statusValues(session);
  const { percent, level, label } = contextGauge(context);
  const { open } = disclosure;
  const extensions = (section?: "context" | "usage" | "session", alerts?: boolean) => (entries ?? [])
    .filter(entry => entry.section === section && (alerts === undefined || Boolean(entry.tone) === alerts))
    .map(entry => <StatusRow key={entry.key} label={entry.label} value={entry.text} tone={entry.tone} />);
  const heading = (key: StatusSection, summary?: ReactNode, name?: string) => <h3 className="pwa-status-heading" data-model={name ? "" : undefined}>
    <button type="button" className="pwa-status-toggle" aria-expanded={open[key]} aria-controls={`${id}-${key}`}
      aria-labelledby={name ? `${id}-model-label ${id}-model-name` : undefined} onClick={() => {
        onToggle?.();
        disclosure.toggle(key);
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
  const showModel = model || thinking || groupName || channel || imageAccount || stale || (quotaSource && quotaGroupId) || extensions("session").length > 0;
  const missing = !showContext && !showUsage && !showModel && !independent.length && !branch && updatedAt === undefined;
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
    {showModel ? <section className="pwa-session-status-block">
      {heading("model", undefined, model)}
      {alerts("session")}
      {stale ? <p className="pwa-status-alerts" data-tone="error">{copy.expired}</p> : null}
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
    <StatusFooter branch={branch} updatedAt={updatedAt} arriving={arrival.arriving} />
  </div>;
}
