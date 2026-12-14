import { useLayoutEffect, useRef } from 'react';
import { pwaContentEasing, pwaMotionShiftDisabled, usePwaMotionDuration } from '@/components/pwa/use-pwa-motion';

// 只复制列表和详情的退场画面。授权与密钥表单在独立 Modal 内，不参与转场。
export function useManagerTransition(depth: number, tab: string) {
  const body = useRef<HTMLDivElement>(null);
  const leaving = useRef<HTMLDivElement>(null);
  const pending = useRef<{ copy: HTMLElement; from: number; scroll: number } | null>(null);
  const enter = usePwaMotionDuration('--pwa-duration-page');
  const exit = usePwaMotionDuration('--pwa-duration-page-out');
  const fade = usePwaMotionDuration('--pwa-duration-fade');

  function capture() {
    const current = body.current;
    if (!current) return;
    const copy = current.cloneNode(true) as HTMLElement;
    copy.removeAttribute('id');
    for (const node of copy.querySelectorAll('[id]')) node.removeAttribute('id');
    pending.current = { copy, from: depth, scroll: current.scrollTop };
  }

  useLayoutEffect(() => {
    const previous = pending.current;
    pending.current = null;
    const current = body.current;
    const layer = leaving.current;
    if (!previous || !current || !layer) return;
    const { from, copy, scroll } = previous;
    const direction = Math.sign(depth - from);
    const duration = !direction ? fade : direction > 0 ? enter : exit;
    if (!duration) return;
    layer.replaceChildren(copy);
    copy.scrollTop = scroll;
    const options = { duration, easing: pwaContentEasing(current) };
    const offset = pwaMotionShiftDisabled(current) ? 0 : direction * 100;
    const incoming = current.animate(
      [
        { opacity: 0, transform: `translateX(${offset}%)` },
        { opacity: 1, transform: 'none' },
      ],
      options,
    );
    const outgoing = copy.animate(
      [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: `translateX(${-offset}%)` },
      ],
      options,
    );
    outgoing.onfinish = () => copy.remove();
    return () => {
      incoming.cancel();
      outgoing.cancel();
      copy.remove();
    };
  }, [depth, tab, enter, exit, fade]);
  return { body, leaving, capture };
}
