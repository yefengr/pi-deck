import { Component, createRef, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { CircleAlert, CircleHelp, CircleStop, Lightbulb, ListTree, LoaderCircle } from "lucide-react";

import { useI18n } from "@/lib/i18n";
import type { ThinkingEntry } from "@/lib/pwa/timeline-presentation";
import type { ThinkingTextParser } from "@/lib/pwa/thinking-text-parser";
import { Collapse } from "./collapse";
import { isSettleCollapse, processGroupSummary, type ProcessGroupState, type ProcessStatus } from "./process-group-state";
import type { ProcessEntry, ProcessGroup as ProcessGroupModel } from "./process-groups";
import { ThinkingParserContext, ThinkingProcessHeading, ThinkingProcessRow } from "./thinking-process-row";
import { ToolCallCopy, ToolCard, ToolTypeIcon } from "./tool-card";
import { ToolIndicatorContext, useToolIndicatorRef, useVisibleToolIndicators, type RunningToolsChange } from "./tool-indicator-visibility";
import { isToolPreparing, toolAction, type ToolIconKind, type ToolStatus } from "./tool-presentation";
import { pwaStandardEasing, usePwaMotionDuration } from "./use-pwa-motion";
import "./process-group.css";

export type { ProcessGroupModel };

const NO_KEYS: readonly string[] = [];

type ProcessGroupSummary = ReturnType<typeof processGroupSummary>;

type ProcessGroupProps = {
  group: ProcessGroupModel;
  state: ProcessGroupState;
  /** 投影中两端是否接同轮正文；CSS 再校验两行是否实际相邻。 */
  compactBefore?: boolean;
  compactAfter?: boolean;
  /** 在线会话中新追加的成员 key：新组整体淡入，已有组内的新成员单独淡入。 */
  enteredKeys?: ReadonlySet<string>;
  onToggle: (groupKey: string, expanded: boolean) => void;
  onRead: (entry: ProcessEntry, trigger: HTMLButtonElement) => void;
  onFocusWithinChange?: (groupKey: string, focused: boolean) => void;
  onRunningToolsChange?: RunningToolsChange;
  onPresentationChange?: () => void;
};

type IconRef = (node: SVGSVGElement | null) => void;

/** 整组成功时组头图标表示内容：工具同属一类时返回该类，类型混合时为 null（步骤列表）。 */
function contentIconKind(group: ProcessGroupModel): ToolIconKind | null {
  const icons = new Set(group.entries.flatMap(entry => entry.kind === "tool" ? [toolAction(entry.value).icon] : []));
  return icons.size === 1 ? [...icons][0]! : null;
}

/**
 * 组头状态槽：运行、失败、中断与未知表达真实状态；Thinking 用 Lightbulb，工具与 Waiting 用旋转图标。
 * 整组成功是常态，不再打勾，改为中性色的内容图标（见 process-group.css）。
 */
function ProcessStatusIcon({ status, thinking, contentKind, iconRef }: { status: ProcessStatus; thinking: boolean; contentKind: ToolIconKind | null; iconRef?: IconRef }) {
  if (status === "running") {
    return thinking
      ? <Lightbulb ref={iconRef} size={16} aria-hidden="true" />
      : <LoaderCircle ref={iconRef} className="pwa-spin" size={16} aria-hidden="true" />;
  }
  if (status === "complete") {
    return contentKind === null ? <ListTree ref={iconRef} size={16} aria-hidden="true" /> : <ToolTypeIcon icon={contentKind} iconRef={iconRef} />;
  }
  if (status === "error") return <CircleAlert ref={iconRef} size={16} aria-hidden="true" />;
  if (status === "interrupted") return <CircleStop ref={iconRef} size={16} aria-hidden="true" />;
  if (status === "neutral") return <Lightbulb ref={iconRef} size={16} aria-hidden="true" />;
  return <CircleHelp ref={iconRef} size={16} aria-hidden="true" />;
}

type ProcessGroupHeadProps = {
  group: ProcessGroupModel;
  state: ProcessGroupState;
  summary: ProcessGroupSummary;
  /** 并入组头的思考；为空时按当前活动或分类摘要显示。 */
  thinkingInHead: ThinkingEntry | null;
  detailsId: string;
  settling: boolean;
  onToggle: (groupKey: string, expanded: boolean) => void;
};

/**
 * 组头承载的思考：运行中的当前思考无论展开与否都并入组头；
 * 没有工具的组结束并收起后保留最后一个有正文的思考摘要，不退回固定的「Thinking」；
 * 展开时明细已逐条列出思考摘要，组头与工具组一致显示分类摘要，避免重复。
 */
function headThinking(group: ProcessGroupModel, state: ProcessGroupState): ThinkingEntry | null {
  const active = runningThinking(state);
  // 组内已有其他成员时，新思考有了文字才接管组头，不先用「Thinking…」占位替换现有摘要。
  if (active !== null) return group.entries.length === 1 || active.text.trim() !== "" ? active : null;
  if (state.activeEntry !== null || state.expanded || group.entries.some(entry => entry.kind === "tool")) return null;
  return group.entries.findLast((entry): entry is ThinkingEntry => entry.kind === "thinking" && entry.text.trim() !== "") ?? null;
}

/** 运行中的当前思考：开头摘要归组头，明细只显示尾部预览，尚无文字时不占位。 */
function runningThinking(state: ProcessGroupState): ThinkingEntry | null {
  const active = state.activeEntry;
  return active?.kind === "thinking" && state.entryStatuses.get(active.key) === "running" ? active : null;
}

type HeadVisual = {
  copyKey: string;
  copy: ReactNode;
  iconKey: string;
  icon: { status: ProcessStatus; thinking: boolean; preparing: boolean; contentKind: ToolIconKind | null };
  alert: { kind: "error" | "unknown" | "interrupted"; label: string | null } | null;
};

type HeadLayersProps = {
  visual: HeadVisual;
  expanded: boolean;
  settle: boolean;
  settling: boolean;
  indicatorRef: IconRef;
  duration: number;
};
type HeadLayersState = { expanded: boolean; live: HeadVisual; held: HeadVisual | null; heldThinkingTitle: string | null };

function headFadeSlot(text = false) {
  return {
    text,
    live: createRef<HTMLSpanElement>(), exit: createRef<HTMLSpanElement>(),
    enterMotion: null as Animation | null, exitMotion: null as Animation | null, exitKey: null as string | null,
  };
}
type HeadFadeSlot = ReturnType<typeof headFadeSlot>;
type HeadFade = { drop: HTMLElement | null; dropKey: string | null; opacity: number; enterFrom: number };
type HeadSnapshot = { icon: HeadFade | null; copy: HeadFade | null; thinkingTitle: string | null };

function readHeadFade(slot: HeadFadeSlot, previous: string, next: string): HeadFade | null {
  const live = slot.live.current;
  if (next === previous || !live || typeof live.animate !== "function") return null;
  const exiting = slot.exit.current?.firstElementChild as HTMLElement | null;
  const liveOpacity = Number(getComputedStyle(live).opacity);
  const exitOpacity = exiting ? Number(getComputedStyle(exiting).opacity) : 0;
  // 反向时复用即将出现的一层的透明度；换成第三个目标时只保留还看得最清楚的旧层。
  const keepExiting = next !== slot.exitKey && exitOpacity > liveOpacity;
  const opacity = keepExiting ? exitOpacity : liveOpacity;
  const dropKey = keepExiting ? slot.exitKey : previous;
  let drop = keepExiting ? exiting : null;
  if (opacity > 0 && !keepExiting) {
    drop = live.cloneNode(true) as HTMLElement;
    const svg = drop.querySelector("svg");
    const liveSvg = live.querySelector("svg");
    if (svg && liveSvg) {
      // 离场的工具图标只留一帧的外观：不续转，也不注册到 Working 的可见运行指示中。
      const style = getComputedStyle(liveSvg);
      svg.style.color = style.color;
      svg.style.transform = style.transform;
      svg.classList.remove("pwa-spin");
      drop.className = "pwa-process-status-slot";
    }
    for (const node of drop.querySelectorAll("[role]")) node.removeAttribute("role");
  }
  return { drop, dropKey, opacity, enterFrom: next === slot.exitKey ? exitOpacity : slot.text ? 0 : 1 - opacity };
}

function playHeadFade(slot: HeadFadeSlot, fade: HeadFade | null, duration: number) {
  const live = slot.live.current;
  const exit = slot.exit.current;
  if (!fade || !live || !exit) return;
  const timing = { duration, easing: pwaStandardEasing(live) };
  slot.enterMotion?.cancel();
  slot.exitMotion?.cancel();
  slot.exitMotion = null;
  exit.replaceChildren();
  slot.exitKey = null;
  // 文字按同一淡化进度在半透明处交棒，避免两个字形同时可见。反向时直接从当前透明度继续。
  const handoff = slot.text && fade.drop !== null;
  const enter = { opacity: fade.enterFrom, easing: handoff ? "linear(0, 0 50%, 0.5 50%, 1)" : "linear" };
  slot.enterMotion = fade.enterFrom === 1 ? null : live.animate([enter, { opacity: 1 }], timing);
  if (!fade.drop) return;
  exit.append(fade.drop);
  slot.exitKey = fade.dropKey;
  const leave = { opacity: fade.opacity, easing: handoff ? "linear(0, 0.5 50%, 1 50%, 1)" : "linear" };
  const motion = fade.drop.animate([leave, { opacity: 0 }], { ...timing, fill: "both" });
  slot.exitMotion = motion;
  void motion.finished.then(() => {
    if (slot.exitMotion !== motion) return;
    slot.exitMotion = null;
    slot.exitKey = null;
    fade.drop?.remove();
    motion.cancel();
  }, () => undefined);
}

/** 提交前抓取真实组头外观，避免准备下一份文案时重新跑思考解析或丢失中途透明度。 */
class ProcessGroupHeadLayers extends Component<HeadLayersProps, HeadLayersState> {
  state: HeadLayersState = { expanded: this.props.expanded, live: this.props.visual, held: null, heldThinkingTitle: null };
  private icon = headFadeSlot();
  private copy = headFadeSlot(true);

  static getDerivedStateFromProps(props: HeadLayersProps, state: HeadLayersState): HeadLayersState {
    const held = props.expanded ? null
      : state.expanded && props.settle ? state.live
        : props.settling ? state.held : null;
    return { expanded: props.expanded, live: props.visual, held, heldThinkingTitle: held === null ? null : state.heldThinkingTitle };
  }

  getSnapshotBeforeUpdate(_props: HeadLayersProps, previous: HeadLayersState): HeadSnapshot {
    const before = previous.held ?? previous.live;
    const next = this.state.held ?? this.state.live;
    return {
      icon: readHeadFade(this.icon, before.iconKey, next.iconKey),
      copy: readHeadFade(this.copy, before.copyKey, next.copyKey),
      // 思考标题有自己的摘要合并时钟；退出期间只保存已经画出的字，不让挂起的摘要回调修改组头。
      thinkingTitle: previous.held === null && this.state.held !== null
        ? this.copy.live.current?.querySelector(".pwa-process-thinking-heading")?.textContent ?? null : null,
    };
  }

  componentDidUpdate(_props: HeadLayersProps, previous: HeadLayersState, snapshot: HeadSnapshot) {
    const { duration } = this.props;
    if (snapshot.thinkingTitle !== null) this.setState({ heldThinkingTitle: snapshot.thinkingTitle });
    playHeadFade(this.icon, snapshot.icon, duration);
    playHeadFade(this.copy, snapshot.copy, duration);
    if ((previous.held === null) === (this.state.held === null)) return;
    for (const [slot, fade] of [[this.icon, snapshot.icon], [this.copy, snapshot.copy]] as const) {
      if (fade) continue;
      for (const motion of [slot.enterMotion, slot.exitMotion]) {
        if (!motion || motion.playState === "finished") continue;
        if (this.state.held) motion.pause();
        else motion.play();
      }
    }
  }

  componentWillUnmount() {
    for (const slot of [this.icon, this.copy]) {
      slot.enterMotion?.cancel();
      slot.exitMotion?.cancel();
    }
  }

  render() {
    const { held, live, heldThinkingTitle } = this.state;
    const { iconKey, icon, copy, alert } = held ?? live;
    const alertCurrent = alert?.kind === live.alert?.kind;
    return <>
      <span className="pwa-process-head-slot">
        <span ref={this.icon.live} className={`pwa-process-status-slot pwa-process-status-${icon.status}${icon.preparing ? " pwa-process-status-preparing" : ""}`}>
          <ProcessStatusIcon {...icon} iconRef={iconKey === live.iconKey ? this.props.indicatorRef : undefined} />
        </span>
        <span ref={this.icon.exit} className="pwa-process-head-outgoing" inert aria-hidden="true" />
      </span>
      <span className="pwa-process-head-slot">
        <span ref={this.copy.live} className="pwa-process-copy">
          {heldThinkingTitle === null ? copy : <span className="pwa-process-thinking-heading" title={heldThinkingTitle}>{heldThinkingTitle}</span>}
        </span>
        <span ref={this.copy.exit} className="pwa-process-head-outgoing" inert aria-hidden="true" />
      </span>
      {alert === null ? null : <span className={`pwa-process-alert pwa-process-alert-${alert.kind}`} role={alertCurrent ? "img" : undefined} aria-label={alertCurrent ? live.alert?.label ?? undefined : undefined} inert={!alertCurrent || undefined} aria-hidden={!alertCurrent || undefined}>
        {alert.kind === "error" ? <CircleAlert size={16} aria-hidden="true" /> : alert.kind === "unknown" ? <CircleHelp size={16} aria-hidden="true" /> : <CircleStop size={16} aria-hidden="true" />}
      </span>}
    </>;
  }
}

/**
 * 组头只渲染推导好的内容：运行中的思考并入组头；其余收起时显示当前成员，展开时显示分类摘要；
 * 运行身份来自真实成员，不新增排队计时或调用轮播。
 */
function ProcessGroupHead({ group, state, summary, thinkingInHead, detailsId, settling, onToggle }: ProcessGroupHeadProps) {
  const { t } = useI18n();
  const active = state.activeEntry;
  const activeStatus: ProcessStatus | null = active === null ? null : state.entryStatuses.get(active.key) ?? "neutral";
  const runningKeys = state.expanded
    ? group.entries.filter(entry => state.entryStatuses.get(entry.key) === "running").map(entry => entry.key)
    : active !== null && activeStatus === "running" ? [active.key] : NO_KEYS;
  // 没有具体运行成员时保持中性，避免给正文前的旧组挂运行状态；Working 只在时间线末尾兜底。
  const iconStatus: ProcessStatus = state.status === "running" && active === null ? "neutral" : state.status;
  const indicatorRef = useToolIndicatorRef(runningKeys);
  const thinking = active?.kind === "thinking" && activeStatus === "running";
  const preparing = active?.kind === "tool" && activeStatus === "running" && isToolPreparing(active.value);
  const summaryAlert = summary.failureCount > 0 ? "error" : summary.unknownCount > 0 ? "unknown" : summary.interruptedCount > 0 ? "interrupted" : null;
  // 左侧状态槽已表达同一状态时不再重复右侧图标；数量仍在组头可访问名称的摘要中。
  const alertKind = summaryAlert === iconStatus ? null : summaryAlert;
  const alertLabel = alertKind === "error" ? t.tools.groupFailed(summary.failureCount)
    : alertKind === "unknown" ? t.tools.statusLabel(String(summary.unknownCount), t.tools.status.unknown)
      : alertKind === "interrupted" ? t.tools.groupInterrupted(summary.interruptedCount) : null;
  const fadeDuration = usePwaMotionDuration("--pwa-duration-fade");
  const contentKind = iconStatus === "complete" ? contentIconKind(group) : null;
  // 同一类转圈图标保持原节点与时钟，即使当前工具或准备中颜色变了。
  const iconKey = `${iconStatus}:${thinking}:${contentKind ?? ""}`;
  // 收起时只有工具作为当前活动直接显示；运行中的思考只经 thinkingInHead 接管组头。
  const shown = thinkingInHead ?? (!state.expanded && active?.kind === "tool" ? active : null);
  const liveKey = shown?.key ?? "summary";
  let copy: ReactNode;
  if (shown?.kind === "thinking") {
    copy = <ThinkingProcessHeading key={shown.key} entry={shown} status={state.entryStatuses.get(shown.key) ?? "neutral"} />;
  } else if (shown?.kind === "tool") {
    copy = <ToolCallCopy value={shown.value} />;
  } else {
    const thinkingOnly = group.entries.every(entry => entry.kind === "thinking");
    copy = <span className="pwa-process-summary" data-thinking={thinkingOnly ? "" : undefined} title={summary.fullLabel}>{summary.fullLabel}</span>;
  }
  // 「+N」只在收起时补足看不到的并行工具；展开时明细已列出。
  if (!state.expanded && shown !== null && shown === active && state.additionalRunningTools > 0) {
    copy = <>{copy}<span className="pwa-process-more" role="status" aria-live="off" aria-label={t.timeline.otherRunningTools(state.additionalRunningTools)}>+{state.additionalRunningTools}</span></>;
  }

  const visual: HeadVisual = {
    copyKey: liveKey, copy, iconKey, icon: { status: iconStatus, thinking, preparing, contentKind },
    alert: alertKind === null ? null : { kind: alertKind, label: alertLabel },
  };
  return <button className="pwa-process-head pwa-timeline-toggle" type="button" aria-expanded={state.expanded} aria-controls={detailsId} aria-label={t.tools.groupToggle(state.expanded, summary.fullLabel)} title={summary.fullLabel} onClick={() => onToggle(group.key, !state.expanded)}>
    <ProcessGroupHeadLayers visual={visual} expanded={state.expanded} settle={isSettleCollapse(state)} settling={settling} indicatorRef={indicatorRef} duration={fadeDuration} />
  </button>;
}

/** 长组按完整高度插值时，下方正文几帧就会被推出屏幕。沿用原过渡的时钟与曲线，
 * 让前一半进度先铺到列表下沿，屏外的剩余行再展开；短组和减少动态效果不变。 */
function paceLongEntry(details: HTMLElement) {
  const list = details.closest(".pwa-message-list");
  const inner = details.firstElementChild;
  if (!list || !inner) return;
  const visible = list.getBoundingClientRect().bottom - details.getBoundingClientRect().top;
  const full = inner.scrollHeight;
  if (visible <= 0 || full <= 2 * visible) return;
  const transition = details.getAnimations().find(motion => motion instanceof CSSTransition && motion.transitionProperty === "grid-template-rows");
  if (!(transition?.effect instanceof KeyframeEffect)) return;
  transition.effect.setKeyframes([
    { gridTemplateRows: "0fr" },
    { gridTemplateRows: `${visible / full}fr` },
    { gridTemplateRows: "1fr" },
  ]);
}

/** 工具状态沿用真实状态；Thinking 的中性态不会出现在工具行。 */
const asToolStatus = (status: ProcessStatus): ToolStatus => status === "neutral" ? "unknown" : status;

/**
 * 过程组：固定左侧状态槽、同字号、单层总折叠与相邻明细短竖线。
 * 展开、业务状态与阅读意图均由父级模型提供，组件只负责呈现、焦点范围通知和真实图标可见性观察。
 */
export function ProcessGroup({ group, state, compactBefore, compactAfter, enteredKeys, onToggle, onRead, onFocusWithinChange, onRunningToolsChange, onPresentationChange }: ProcessGroupProps) {
  const { t } = useI18n();
  const summary = processGroupSummary(group, state.entryStatuses, t.tools);
  const detailsId = `pwa-process-${useId().replace(/:/g, "")}`;
  const { groupRef, register, observe } = useVisibleToolIndicators(group.key, onRunningToolsChange);
  const [settling, setSettling] = useState(false);

  const observeRef = useRef(observe);
  const presentationRef = useRef(onPresentationChange);
  useLayoutEffect(() => {
    observeRef.current = observe;
    presentationRef.current = onPresentationChange;
  });
  const presentation = useCallback((freshEntry: boolean) => {
    const details = document.getElementById(detailsId);
    if (freshEntry && details) paceLongEntry(details);
    observeRef.current();
    presentationRef.current?.();
    // 由 Collapse 的现有提交通知释放组头，等待真实退出而不是另开一个相似时钟。
    setSettling(details?.hasAttribute("data-exit") ?? false);
  }, [detailsId]);

  const [parsers] = useState(() => new Map<string, ThinkingTextParser>());
  // 成员离开本组后释放其解析器；仍在的成员保留增量进度。
  useEffect(() => {
    const keys = new Set(group.entries.map(entry => entry.key));
    for (const key of parsers.keys()) if (!keys.has(key)) parsers.delete(key);
  });

  const focusRegion = useRef<HTMLDivElement>(null);
  const focusReported = useRef(false);
  const focusKey = useRef(group.key);
  const focusCallback = useRef(onFocusWithinChange);
  useLayoutEffect(() => {
    focusKey.current = group.key;
    focusCallback.current = onFocusWithinChange;
  });
  const reportFocus = useCallback((focused: boolean) => {
    if (focused === focusReported.current) return;
    focusReported.current = focused;
    focusCallback.current?.(focusKey.current, focused);
  }, []);
  // 聚焦成员的移除不保证有可观察的焦点事件，每次提交都核对明细范围。
  useLayoutEffect(() => {
    reportFocus(focusRegion.current?.contains(document.activeElement) ?? false);
  });
  useEffect(() => () => {
    if (!focusReported.current) return;
    focusReported.current = false;
    focusCallback.current?.(focusKey.current, false);
  }, [reportFocus]);
  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    reportFocus(next instanceof Node && event.currentTarget.contains(next));
  };

  const only = group.entries.length === 1 ? group.entries[0]! : null;
  const groupEntering = enteredKeys?.has(group.entries[0]!.key) === true;
  const enterClass = groupEntering ? " pwa-row-enter" : "";
  const staticTrace = only?.kind === "thinking" && !only.streaming && !only.text.trim()
    && state.additionalRunningTools === 0
    && summary.failureCount === 0 && summary.interruptedCount === 0 && summary.unknownCount === 0;

  if (staticTrace) {
    return <article ref={groupRef} className={`pwa-process-group pwa-timeline-row${enterClass}`} data-timeline-key={group.key} data-viewport-row={group.key} aria-label={t.timeline.processGroup}>
      <div className="pwa-process-head pwa-process-head-static">
        <span className="pwa-process-status-slot"><Lightbulb size={16} aria-hidden="true" /></span>
        <span>{t.timeline.thinkingTrace}</span>
      </div>
    </article>;
  }

  const thinkingInHead = headThinking(group, state);
  const thinkingActive = runningThinking(state);
  // 仍有成员运行的组在末尾持续增长，声明为实时行，跟随时平滑接续。
  return <ThinkingParserContext value={parsers}><ToolIndicatorContext value={register}><article ref={groupRef} className={`pwa-process-group pwa-timeline-row${enterClass}`} data-timeline-key={group.key} data-viewport-row={group.key} data-viewport-live={state.status === "running" ? "true" : undefined} aria-label={t.timeline.processGroup}
    data-compact-before={compactBefore || undefined} data-compact-after={compactAfter || undefined}>
    <ProcessGroupHead group={group} state={state} summary={summary} thinkingInHead={thinkingInHead} detailsId={detailsId} settling={settling} onToggle={onToggle} />
    <Collapse open={state.expanded} id={detailsId} className="pwa-process-details" settle={isSettleCollapse(state)} onPresentationChange={presentation}>
      <div ref={focusRegion} className="pwa-process-entries" onFocusCapture={() => reportFocus(true)} onBlurCapture={handleBlur}>
        {group.entries.map((entry, index) => <div key={entry.key} className={`pwa-process-entry${index > 0 && enteredKeys?.has(entry.key) ? " pwa-row-enter" : ""}`} data-process-entry-key={entry.key}>
          {entry.kind === "tool"
            ? <ToolCard value={entry.value} status={asToolStatus(state.entryStatuses.get(entry.key) ?? "neutral")} indicatorKeys={[entry.key]} onRead={trigger => onRead(entry, trigger)} />
            : <ThinkingProcessRow entry={entry} status={state.entryStatuses.get(entry.key) ?? "neutral"} headingInHead={entry === thinkingActive} onRead={trigger => onRead(entry, trigger)} />}
        </div>)}
      </div>
    </Collapse>
  </article></ToolIndicatorContext></ThinkingParserContext>;
}
