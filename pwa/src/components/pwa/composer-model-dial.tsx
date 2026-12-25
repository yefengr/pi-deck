import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronDown, Star } from "lucide-react";
import type { ThinkingLevel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import { ComposerPanelItem } from "./composer-menu-state";
import "./composer-model-dial.css";

const levelLabels = { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" } satisfies Record<ThinkingLevel, string>;
const MAX_COMPACT_LEVEL_CELL = 54;
const LEVEL_LABEL_GAP = 2;

function useEffortViewport(levels: readonly ThinkingLevel[] | null | undefined, selected: number) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const ticksRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const ticks = ticksRef.current;
    if (!viewport || !ticks) return;
    const labels = [...ticks.querySelectorAll("b")];
    const layout = () => {
      // 测实际字体宽度。只有并排放不下才隐藏非选中文案，轨道端点另留出文字的悬伸量。
      const widths = labels.map(label => label.getBoundingClientRect().width);
      const edgeWidth = Math.ceil(Math.max(widths[0] ?? 0, widths.at(-1) ?? 0));
      const labelCell = Math.ceil(Math.max(0, ...widths.slice(1).map((width, index) => (widths[index] + width) / 2)) + LEVEL_LABEL_GAP);
      viewport.style.setProperty("--pwa-effort-edge-label-width", `${edgeWidth}px`);
      viewport.style.setProperty("--pwa-effort-label-cell-size", labelCell <= MAX_COMPACT_LEVEL_CELL ? `${labelCell}px` : "0px");
      viewport.toggleAttribute("data-overflow", viewport.scrollWidth > viewport.clientWidth);
      const bounds = labels.map(label => label.getBoundingClientRect());
      viewport.toggleAttribute("data-current-only", bounds.some((label, index) => index > 0 && bounds[index - 1].right + LEVEL_LABEL_GAP > label.left));
      const current = ticks.children[selected]?.getBoundingClientRect();
      const text = bounds[selected];
      if (!current || !text) return;
      const start = Math.min(current.left, text.left);
      const end = Math.max(current.right, text.right);
      const { left } = viewport.getBoundingClientRect();
      const right = left + viewport.clientWidth;
      if (start < left || end > right) viewport.scrollLeft += (start + end - left - right) / 2;
    };
    layout();
    const observer = new ResizeObserver(layout);
    for (const node of [viewport, ticks, ...labels]) observer.observe(node);
    return () => observer.disconnect();
  }, [levels, selected]);
  return { viewportRef, ticksRef };
}

export function ComposerModelDial({ modelName, levels, thinking, disabled, adjusting, invalid, onToggle, onSetThinking, star }: {
  modelName: string;
  levels?: readonly ThinkingLevel[] | null;
  thinking: ThinkingLevel | null;
  disabled: boolean;
  adjusting: boolean;
  invalid: boolean;
  onToggle: () => void;
  onSetThinking: (level: ThinkingLevel) => void;
  star?: { saved: boolean; pending: boolean; activate: () => void };
}) {
  const { locale, t } = useI18n();
  const [preview, setPreview] = useState<number | null>(null);
  const rangeRef = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  const selected = thinking === null ? -1 : levels?.indexOf(thinking) ?? -1;
  const step = !disabled && preview !== null && levels?.[preview] ? preview : selected;
  const adjust = !invalid && levels && levels.length > 1 && selected >= 0;
  const { viewportRef, ticksRef } = useEffortViewport(levels, adjust ? selected : -1);
  const starLabel = star?.saved
    ? (locale === "en" ? "Already the project default" : "已设为项目默认")
    : (locale === "en" ? "Set as project default" : "设为项目默认");

  useLayoutEffect(() => {
    const range = rangeRef.current;
    if (!range) return;
    // 浏览器原生 change 在拖动结束后才触发；React 的 onChange 会逐帧触发。
    const commit = () => {
      const level = levels?.[range.valueAsNumber];
      setPreview(null);
      if (!disabled && !cancelled.current && level !== undefined && level !== thinking) onSetThinking(level);
    };
    range.addEventListener("change", commit);
    return () => range.removeEventListener("change", commit);
  }, [adjust, disabled, levels, thinking, onSetThinking]);

  const previewing = !disabled && preview !== null;
  const cancel = () => {
    cancelled.current = true;
    if (rangeRef.current) rangeRef.current.valueAsNumber = selected;
    setPreview(null);
  };
  return <div className="pwa-composer-model-dial">
    <div className="pwa-composer-model-selection">
      <ComposerPanelItem className="pwa-composer-model-toggle" data-command-view="settings"
        aria-expanded={false} aria-label={`${t.commands.changeModel} · ${modelName}`} disabled={disabled} onClick={onToggle}>
        <span className="pwa-composer-dial-model-name"><span>{modelName}</span><ChevronDown size={16} aria-hidden="true" /></span>
      </ComposerPanelItem>
      {star && <ComposerPanelItem className="pwa-composer-default-star" aria-label={starLabel} title={starLabel} aria-pressed={star.saved}
        aria-busy={star.pending || undefined} disabled={disabled || star.pending || previewing} onClick={star.activate}><Star size={20} aria-hidden="true" /></ComposerPanelItem>}
    </div>
    {adjust && <div ref={viewportRef} className="pwa-composer-model-effort" data-swipe-ignore data-adjusting={previewing || undefined}
      style={{ "--pwa-composer-level-count": levels.length, "--pwa-composer-level-step": step, "--pwa-composer-level-selected": selected } as CSSProperties}>
      <div className="pwa-composer-effort-content"><div className="pwa-composer-effort-rail">
        {/* 溢出时从其他刻度起手可横向浏览；点按仍选档，选中刻度保留原生拖动。 */}
        <div ref={ticksRef} className="pwa-composer-effort-ticks" aria-hidden="true" onClick={event => {
          if (disabled || adjusting) return;
          const { left, width } = event.currentTarget.getBoundingClientRect();
          const level = levels[Math.floor((event.clientX - left) * levels.length / width)];
          if (level && level !== thinking) {
            rangeRef.current?.focus({ preventScroll: true });
            onSetThinking(level);
          }
        }}>
          {levels.map((level, index) => <span key={level} data-current={index === step || undefined}><b>{levelLabels[level]}</b></span>)}
        </div>
        <input ref={rangeRef} type="range" aria-label={t.commands.thinkingLevel} aria-valuetext={levels[step]} min={0} max={levels.length - 1} step={1}
          disabled={disabled && !adjusting} aria-disabled={adjusting || undefined} value={step}
          // 等待调档回执时保留键盘焦点，只拦截会改变值的输入，仍允许 Tab 和 Escape。
          onKeyDown={event => {
            if (!/^(Arrow|Home|End|Page)/.test(event.key)) return;
            if (disabled) event.preventDefault();
            else cancelled.current = false;
          }}
          onPointerDown={event => {
            if (disabled) event.preventDefault();
            else cancelled.current = false;
          }}
          onPointerUp={event => { if (event.currentTarget.valueAsNumber === selected) setPreview(null); }}
          onPointerCancel={cancel}
          onChange={event => { if (!disabled && !cancelled.current) setPreview(event.currentTarget.valueAsNumber); }} />
      </div></div>
    </div>}
  </div>;
}
