import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronDown, ChevronRight, Star } from "lucide-react";
import type { ThinkingLevel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import { ComposerPanelItem } from "./composer-menu-state";

const levelLabels = { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" } satisfies Record<ThinkingLevel, string>;

export function ComposerModelDial({ modelName, levels, thinking, expanded, disabled, adjusting, invalid, onToggle, onSetThinking, star }: {
  modelName: string;
  levels?: readonly ThinkingLevel[] | null;
  thinking: ThinkingLevel | null;
  expanded: boolean;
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
  const selected = thinking === null ? -1 : levels?.indexOf(thinking) ?? -1;
  const step = preview !== null && levels?.[preview] ? preview : selected;
  const adjust = !invalid && levels && levels.length > 1 && selected >= 0;
  const canToggle = !invalid || !expanded;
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
      if (!disabled && level !== undefined && level !== thinking) onSetThinking(level);
    };
    range.addEventListener("change", commit);
    return () => range.removeEventListener("change", commit);
  }, [adjust, disabled, levels, thinking, onSetThinking]);

  if (!canToggle) return null;
  const levelLabel = adjust ? levelLabels[levels[step]] : null;
  const toggleLabel = expanded ? (locale === "en" ? "Collapse model list" : "收起模型列表") : `${t.commands.changeModel} · ${modelName}`;
  return <div className="pwa-composer-model-dial" data-expanded={expanded || undefined}>
    <div className="pwa-composer-model-selection">
      <ComposerPanelItem className="pwa-composer-model-toggle" data-command-view={expanded ? "models" : "settings"}
        aria-expanded={expanded} aria-label={toggleLabel} disabled={!expanded && disabled} onClick={onToggle}>
        {levelLabel && <strong className="pwa-composer-level-title">{levelLabel}</strong>}
        <span className="pwa-composer-dial-model-name"><span>{modelName}</span>{expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}</span>
      </ComposerPanelItem>
      {star && <ComposerPanelItem className="pwa-composer-default-star" aria-label={starLabel} title={starLabel} aria-pressed={star.saved}
        aria-busy={star.pending || undefined} disabled={disabled || star.pending || preview !== null} onClick={star.activate}><Star size={20} aria-hidden="true" /></ComposerPanelItem>}
    </div>
    {adjust && <div className="pwa-composer-model-effort" data-swipe-ignore data-adjusting={preview !== null || undefined}
      style={{ "--pwa-composer-level-count": levels.length, "--pwa-composer-level-step": step } as CSSProperties}>
      <div className="pwa-composer-effort-ticks" aria-hidden="true">
        {levels.map((level, index) => <span key={level} data-current={index === step || undefined}>{levelLabels[level]}</span>)}
      </div>
      <input ref={rangeRef} type="range" aria-label={t.commands.thinkingLevel} aria-valuetext={levels[step]} min={0} max={levels.length - 1} step={1}
        disabled={disabled && !adjusting} aria-disabled={adjusting || undefined} value={step}
        // 等待调档回执时保留键盘焦点，只拦截会改变值的输入，仍允许 Tab 和 Escape。
        onKeyDown={event => { if (disabled && /^(Arrow|Home|End|Page)/.test(event.key)) event.preventDefault(); }}
        onPointerDown={event => { if (disabled) event.preventDefault(); }}
        onChange={event => { if (!disabled) setPreview(event.currentTarget.valueAsNumber); }} onPointerCancel={() => setPreview(null)} />
    </div>}
  </div>;
}
