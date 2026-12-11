import { Component, type RefObject } from "react";
import type { CompactionNotice } from "@/lib/pwa/operation-feedback";
import type { RunCompletion } from "@/lib/pwa/run-completion";
import { readPwaMotionDuration } from "@/lib/ui/motion-duration";
import { pwaStandardEasing } from "./use-pwa-motion";

type Props = {
  listRef: RefObject<HTMLDivElement | null>;
  compacting: boolean;
  running: boolean;
  notices: readonly CompactionNotice[];
  completions: ReadonlyMap<string, RunCompletion>;
};
type Snapshot = {
  kind: "compaction" | "working";
  ids: readonly string[];
  copy: HTMLElement;
  opacity: number;
  rect: DOMRect;
};

/** 只在末尾状态被真实终态原位接管时淡出旧内容；副本不进入文档流，也不参与视口计算。 */
export class TimelineStatusHandoff extends Component<Props> {
  private clear?: () => void;

  getSnapshotBeforeUpdate(previous: Props): Snapshot | null {
    const { listRef, compacting, notices, completions } = this.props;
    const kind = previous.compacting && !compacting ? "compaction" : "working";
    const ids = kind === "compaction" ? notices.filter(notice => !previous.notices.some(old => old.id === notice.id)).map(notice => notice.id)
      : completions === previous.completions ? [] : [...completions.keys()].filter(group => !previous.completions.has(group));
    if (!ids.length) return null;
    const selector = kind === "compaction" ? ".pwa-compaction-status" : ".pwa-turn-activity[data-working]";
    const row = listRef.current?.querySelector<HTMLElement>(`:scope > ${selector}`);
    const visual = row?.querySelector<HTMLElement>(kind === "compaction" ? ".pwa-activity-visual" : ".pwa-turn-activity-working");
    if (!row || !visual) return null;
    const opacity = Number(getComputedStyle(visual).opacity);
    if (opacity <= 0) return null;
    const copy = visual.cloneNode(true) as HTMLElement;
    const oldSpin = visual.querySelector(".pwa-spin");
    const spin = copy.querySelector<SVGElement>(".pwa-spin");
    if (oldSpin && spin) {
      spin.classList.remove("pwa-spin");
      spin.style.transform = getComputedStyle(oldSpin).transform;
    }
    copy.classList.add("pwa-activity-retiring");
    copy.setAttribute("aria-hidden", "true");
    copy.inert = true;
    return { kind, ids, copy, opacity, rect: row.getBoundingClientRect() };
  }

  componentDidUpdate(previous: Props, _state: unknown, snapshot: Snapshot | null) {
    if (snapshot || this.props.compacting && !previous.compacting || this.props.running && !previous.running) this.clear?.();
    if (!snapshot) return;
    const target = this.props.listRef.current?.querySelector<HTMLElement>(":scope > .pwa-bottom-sentinel")?.previousElementSibling;
    if (!(target instanceof HTMLElement) || target.classList.contains("pwa-enter-after-settle")) return;
    const id = snapshot.kind === "compaction" ? target.dataset.compactionId : target.dataset.viewportCompletion;
    if (id === undefined || !snapshot.ids.includes(id)) return;
    // 只有足够高且同锚点的终态才接管旧内容，不能把旧文字搬到另一行。
    const rect = target.getBoundingClientRect();
    const centerDelta = (rect.top + rect.height / 2) - (snapshot.rect.top + snapshot.rect.height / 2);
    if (rect.height < snapshot.rect.height || Math.abs(centerDelta) >= snapshot.rect.height / 2) return;
    const duration = readPwaMotionDuration("--pwa-duration-fade");
    if (duration <= 0 || typeof target.animate !== "function") return;
    target.append(snapshot.copy);
    const timing = { duration, easing: pwaStandardEasing(target) };
    const exit = snapshot.copy.animate([{ opacity: snapshot.opacity }, { opacity: 0 }], timing);
    const result = target.querySelector(".pwa-compaction-result");
    const enter = result?.animate([{ opacity: 0 }, { opacity: 1 }], timing);
    this.clear = () => {
      exit.onfinish = null;
      snapshot.copy.remove();
      exit.cancel();
      enter?.cancel();
      this.clear = undefined;
    };
    exit.onfinish = this.clear;
  }

  componentWillUnmount() { this.clear?.(); }
  render() { return null; }
}
