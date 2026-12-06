import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { Menu } from "@mantine/core";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";

const COMPOSER_MENU_GAP = 8;
const INITIAL_OFFSET = { mainAxis: COMPOSER_MENU_GAP, crossAxis: 0 };

export function useComposerMenuMiddlewares() {
  const { shift } = useFloatingSafeMiddlewares();
  return useMemo<NonNullable<Menu.Props["middlewares"]>>(() => ({
    flip: false,
    shift: { ...shift, crossAxis: false },
    size: {
      // 只按卡片上沿与视口安全区之间的空间限高，绝不向下翻转。
      padding: shift.padding,
      apply({ availableHeight, elements }) {
        elements.floating.style.setProperty("--pwa-composer-menu-available-height", `${Math.max(0, availableHeight)}px`);
      },
    },
  }), [shift]);
}

/** 保留真实按钮作为 Menu.Target，只把 Floating 的对齐点移到卡片外沿。 */
export function useComposerMenuOffset(
  cardRef: RefObject<HTMLDivElement | null>,
  triggerRef: RefObject<HTMLButtonElement | null>,
  opened: boolean,
  alignment: "start" | "end",
) {
  const [offset, setOffset] = useState(INITIAL_OFFSET);
  useLayoutEffect(() => {
    const card = cardRef.current;
    const trigger = triggerRef.current;
    if (!opened || !card || !trigger) return;
    const measure = () => {
      const cardRect = card.getBoundingClientRect();
      // 插槽保持原有直接子节点结构；只测真实且有高度的托盘，不为缺省插槽增加占位。
      const tray = card.previousElementSibling;
      const trayRect = tray instanceof HTMLElement && tray.tagName !== "INPUT" ? tray.getBoundingClientRect() : null;
      if (trayRect && trayRect.height > 0) observer.observe(tray!);
      const top = trayRect && trayRect.height > 0 ? Math.min(cardRect.top, trayRect.top) : cardRect.top;
      const triggerRect = trigger.getBoundingClientRect();
      const mainAxis = triggerRect.top - top + COMPOSER_MENU_GAP;
      const crossAxis = alignment === "start" ? cardRect.left - triggerRect.left : cardRect.right - triggerRect.right;
      setOffset(current => current.mainAxis === mainAxis && current.crossAxis === crossAxis ? current : { mainAxis, crossAxis });
    };
    // 草稿、附件、提示与托盘都能向上长高，仅观察按钮无法感知这些变化。
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(card);
    observer.observe(trigger);
    if (card.parentElement) observer.observe(card.parentElement);
    return () => observer.disconnect();
  }, [cardRef, triggerRef, opened, alignment]);
  return offset;
}
