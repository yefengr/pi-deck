import { Component, createRef, useRef, type RefObject } from "react";
import { UnstyledButton } from "@mantine/core";
import { CircleAlert, LoaderCircle } from "lucide-react";
import type { OperationHint } from "@/lib/pwa/operation-feedback";
import { hasValidPageFocus } from "./composer-menu-state";
import { hideDuringOwnSend, presenceProps, usePresence } from "./use-presence";
import { pwaStandardEasing, usePwaMotionDuration } from "./use-pwa-motion";
import "./composer-hint.css";

function sameHint(a: OperationHint, b: OperationHint): boolean {
  return a.transitionKey === b.transitionKey && a.text === b.text && a.tone === b.tone && a.busy === b.busy && a.exitImmediately === b.exitImmediately
    && a.countdown?.seconds === b.countdown?.seconds && a.countdown?.suffix === b.countdown?.suffix
    && a.action?.label === b.action?.label && a.action?.disabled === b.action?.disabled && a.action?.onAction === b.action?.onAction;
}

function sameHintState(a: OperationHint, b: OperationHint): boolean {
  if (a.transitionKey !== undefined || b.transitionKey !== undefined) return a.transitionKey === b.transitionKey;
  return a.busy === b.busy && a.tone === b.tone && Boolean(a.action) === Boolean(b.action);
}

const PARTS = ["icon", "text", "action"] as const;
const MAX_RETIRING_ROWS = 2;
type Part = typeof PARTS[number];
const partNode = (row: Element, part: Part) => row.querySelector<HTMLElement | SVGElement>(`[data-hint-part="${part}"]`);
const opacity = (node: Element) => Number(getComputedStyle(node).opacity);

function visuals(hint: OperationHint) {
  return {
    icon: hint.busy ? "spinner" : hint.tone === "error" || hint.tone === "warning" ? hint.tone : null,
    // 图标的增减会改变文字左缘，也需要保留原位置的旧文字。
    text: JSON.stringify([hint.text, hint.countdown, hint.tone, hint.busy]),
    action: hint.action ? JSON.stringify([hint.action.label, Boolean(hint.action.disabled)]) : null,
  };
}

type RetiringPart = { node: HTMLElement | SVGElement; value: string; from: number };
type Outgoing = { row: HTMLParagraphElement; parts: Map<Part, RetiringPart & { animation: Animation }> };
type HintSwap = { row: HTMLParagraphElement; outgoing: Map<Part, RetiringPart>; incoming: Map<Part, string | null> };
type HintSnapshot = { lostAction?: HTMLElement; swap?: HintSwap };

function captureSwap(line: HTMLParagraphElement, old: OperationHint, next: OperationHint): HintSwap | undefined {
  const previous = visuals(old);
  const current = visuals(next);
  const changed = PARTS.filter(part => previous[part] !== current[part]);
  if (!changed.length) return;
  const row = line.cloneNode(true) as HTMLParagraphElement;
  row.className = "pwa-composer-hint-line pwa-composer-hint-visual";
  row.removeAttribute("role");
  const action = partNode(row, "action");
  if (action) {
    // 只复制操作文字与占位尺寸，不复制任何真实按钮或焦点轮廓。
    const label = row.ownerDocument.createElement("b");
    label.className = "pwa-composer-hint-action";
    label.dataset.hintPart = "action";
    label.toggleAttribute("data-disabled", Boolean(old.action?.disabled));
    label.textContent = action.textContent;
    action.replaceWith(label);
  }
  const lineOpacity = opacity(line);
  const outgoing = new Map<Part, RetiringPart>();
  for (const part of PARTS) {
    const node = partNode(row, part);
    if (!node) continue;
    const original = partNode(line, part)!;
    const value = previous[part];
    const from = changed.includes(part) ? opacity(original) * lineOpacity : 0;
    if (!from || value === null) { node.style.visibility = "hidden"; continue; }
    if (part === "icon") node.style.transform = getComputedStyle(original).transform;
    outgoing.set(part, { node, value, from });
  }
  return { row, outgoing, incoming: new Map(changed.map(part => [part, current[part]])) };
}

type HintLineProps = {
  shown: OperationHint;
  leaving: boolean;
  instant: boolean;
  duration: number;
  focusFallbackRef?: RefObject<HTMLElement | null>;
};

/** 提交前采样实际透明度；业务 DOM 在同一次提交里直接交给当前提示。 */
class ComposerHintLine extends Component<HintLineProps, object, HintSnapshot> {
  private lineRef = createRef<HTMLParagraphElement>();
  private visualsRef = createRef<HTMLDivElement>();
  private entering = new Map<Part, Animation>();
  private retiring = new Set<Outgoing>();
  private actionUsedPointer = false;

  getSnapshotBeforeUpdate(prev: HintLineProps): HintSnapshot {
    const { shown, leaving, instant } = this.props;
    const line = this.lineRef.current!;
    const replaced = !sameHintState(prev.shown, shown);
    const focus = line.ownerDocument.activeElement;
    const invalidAction = leaving || !shown.action || shown.action.disabled || replaced && prev.shown.action?.label !== shown.action.label;
    // 只补救键盘焦点；点按提示操作不应让触屏弹出软键盘。
    const lostAction = invalidAction && !this.actionUsedPointer && focus instanceof HTMLElement && focus === partNode(line, "action") && focus.matches(":focus-visible") ? focus : undefined;
    return { lostAction, swap: replaced && !leaving && !prev.leaving && !instant && !prev.instant && typeof line.animate === "function"
      ? captureSwap(line, prev.shown, shown) : undefined };
  }

  componentDidUpdate(prev: HintLineProps, _state: object, { lostAction, swap }: HintSnapshot) {
    const { duration, focusFallbackRef, instant, leaving } = this.props;
    const line = this.lineRef.current!;
    if (lostAction && (line.ownerDocument.activeElement === lostAction || !hasValidPageFocus())) {
      focusFallbackRef?.current?.focus({ preventScroll: true });
    }
    if (leaving && !prev.leaving) {
      // 收拢前丢掉更早的状态，当前文案也不因撤销入场动画而突然亮一帧。
      for (const part of this.entering.keys()) {
        const node = partNode(line, part);
        if (node) node.style.opacity = String(opacity(node));
      }
    }
    if (!leaving && prev.leaving) for (const part of PARTS) partNode(line, part)?.style.removeProperty("opacity");
    if (instant || leaving) this.clearAnimations();
    if (!swap) return;
    const timing = { duration, easing: pwaStandardEasing(line) };
    const lineOpacity = opacity(line);
    for (const [part, value] of swap.incoming) {
      this.entering.get(part)?.cancel();
      this.entering.delete(part);
      const node = partNode(line, part);
      if (value === null || !node) continue;
      // 快速折返时，同一视觉内容由退场层接回活层，延续当前透明度而不叠加两份。
      let from = 0;
      for (const layer of this.retiring) {
        const retired = layer.parts.get(part);
        if (!retired || retired.value !== value) continue;
        from = Math.max(from, opacity(retired.node));
        this.removePart(layer, part);
      }
      const animation = node.animate([{ opacity: lineOpacity ? Math.min(1, from / lineOpacity) : 0 }, { opacity: 1 }], timing);
      this.entering.set(part, animation);
      animation.onfinish = () => { if (this.entering.get(part) === animation) this.entering.delete(part); };
    }
    if (!swap.outgoing.size) return;
    const layer: Outgoing = { row: swap.row, parts: new Map() };
    this.visualsRef.current!.append(layer.row);
    this.retiring.add(layer);
    for (const [part, visual] of swap.outgoing) {
      const animation = visual.node.animate([{ opacity: visual.from }, { opacity: 0 }], { ...timing, fill: "both" });
      layer.parts.set(part, { ...visual, animation });
      animation.onfinish = () => this.removePart(layer, part);
    }
    // 频繁替换时保留当前最可见的两层，不累积快照或排队重播已失效的状态。
    if (this.retiring.size > MAX_RETIRING_ROWS) {
      const strength = (item: Outgoing) => Math.max(...[...item.parts.values()].map(visual => opacity(visual.node)));
      const faintest = [...this.retiring].reduce((a, b) => strength(a) <= strength(b) ? a : b);
      for (const part of faintest.parts.keys()) this.removePart(faintest, part);
    }
  }

  componentWillUnmount() {
    const line = this.lineRef.current;
    const { focusFallbackRef } = this.props;
    const action = line && partNode(line, "action");
    if (action && focusFallbackRef && !this.actionUsedPointer && action === action.ownerDocument.activeElement && action.matches(":focus-visible")) {
      // exitImmediately 不提交 leaving；仅在原输入框仍存在且没有其他焦点时补救键盘焦点。
      queueMicrotask(() => {
        const input = focusFallbackRef.current;
        if (input?.isConnected && !hasValidPageFocus()) input.focus({ preventScroll: true });
      });
    }
    this.clearAnimations();
  }

  private removePart(layer: Outgoing, part: Part) {
    const visual = layer.parts.get(part);
    if (!visual) return;
    visual.node.style.visibility = "hidden";
    visual.animation.cancel();
    layer.parts.delete(part);
    if (layer.parts.size) return;
    layer.row.remove();
    this.retiring.delete(layer);
  }

  private clearAnimations() {
    for (const animation of this.entering.values()) animation.cancel();
    this.entering.clear();
    for (const layer of this.retiring) for (const part of layer.parts.keys()) this.removePart(layer, part);
  }

  render() {
    const { shown, leaving, instant } = this.props;
    return <>
      <p ref={this.lineRef} className={leaving ? "pwa-composer-hint-line pwa-presence" : "pwa-composer-hint pwa-composer-hint-line pwa-presence"}
        role={leaving ? undefined : "status"} data-tone={shown.tone} {...presenceProps({ rendered: shown, leaving })}>
        {shown.busy ? <LoaderCircle data-hint-part="icon" className="pwa-spin" size={16} aria-hidden="true" />
          : shown.tone === "error" || shown.tone === "warning" ? <CircleAlert data-hint-part="icon" size={16} aria-hidden="true" /> : null}
        {shown.countdown ? <span data-hint-part="text" className="pwa-composer-countdown pwa-tabular">
          <span>{shown.text}</span>
          <span><span className="pwa-composer-seconds">{shown.countdown.seconds}</span>{shown.countdown.suffix}</span>
        </span> : <span data-hint-part="text">{shown.text}</span>}
        {shown.action && !leaving ? <UnstyledButton data-hint-part="action" className="pwa-composer-hint-action" type="button" disabled={shown.action.disabled}
          onPointerDown={() => { this.actionUsedPointer = true; }} onBlur={() => { this.actionUsedPointer = false; }}
          onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) this.actionUsedPointer = false; }}
          onKeyDown={() => { this.actionUsedPointer = false; }} onClick={shown.action.onAction}>{shown.action.label}</UnstyledButton> : null}
      </p>
      {!instant ? <div ref={this.visualsRef} className="pwa-composer-hint-visuals" aria-hidden="true" inert /> : null}
    </>;
  }
}

/** 外层锚定托盘或卡片上沿；内层让面板能持续观察实际可用高度，不必跟踪提示节点的挂载。 */
export function ComposerHint({ hint, instant = false, focusFallbackRef }: {
  hint: OperationHint | null;
  instant?: boolean;
  focusFallbackRef?: RefObject<HTMLElement | null>;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  const duration = usePwaMotionDuration("--pwa-duration-fade");
  const presence = usePresence(hint, sameHint, { skipExit: () => hideDuringOwnSend(slotRef.current) });
  // 同步结束与发送解锁同帧提交，不能让淡出副本继续显示相反的状态。
  const shown = presence.leaving && presence.rendered?.exitImmediately ? null : presence.rendered;
  return <div className="pwa-composer-hint-anchor"><div className="pwa-composer-hint-layer">
    {shown && <div ref={slotRef} className="pwa-composer-hint-slot" data-instant={instant || undefined} {...presenceProps(presence)}>
      <ComposerHintLine shown={shown} leaving={presence.leaving} instant={instant} duration={duration} focusFallbackRef={focusFallbackRef} />
    </div>}
  </div></div>;
}
