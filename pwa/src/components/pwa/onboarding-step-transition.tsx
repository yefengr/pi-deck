import { useImperativeHandle, useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import type { InstallOffer } from "./pwa-install";
import { pwaStandardEasing, usePwaMotionDuration } from "./use-pwa-motion";

type Step = 1 | 2;

type CapturedStep = {
  offer: InstallOffer;
  step: Step;
  snapshot: HTMLDivElement;
  outgoingOpacity: number;
  incomingOpacity: number;
};

export type OnboardingStepTransitionHandle = { capture: () => void };

/** 只在换步按钮触发时交接视觉；进度和真实步骤不等待动画。 */
export function OnboardingStepTransition({ ref, offer, step, children }: {
  ref: Ref<OnboardingStepTransitionHandle>;
  offer: InstallOffer;
  step: Step;
  children: ReactNode;
}) {
  const liveRef = useRef<HTMLDivElement>(null);
  const leavingRef = useRef<HTMLDivElement>(null);
  const capturedRef = useRef<CapturedStep | null>(null);
  const duration = usePwaMotionDuration("--pwa-duration-fade");

  useImperativeHandle(ref, () => ({
    capture() {
      const live = liveRef.current;
      if (!live) return;
      const leaving = leavingRef.current?.firstElementChild;
      // DOM 副本只是退场画面：不挂载第二份业务组件，也不保留其 ID。
      const snapshot = live.cloneNode(true) as HTMLDivElement;
      snapshot.removeAttribute("id");
      for (const identified of snapshot.querySelectorAll("[id]")) identified.removeAttribute("id");
      capturedRef.current = {
        offer, step, snapshot,
        outgoingOpacity: Number(getComputedStyle(live).opacity),
        // 反向切换时，新的真实层从当前退场层的透明度接手。
        incomingOpacity: leaving ? Number(getComputedStyle(leaving).opacity) : 0,
      };
    },
  }), [offer, step]);

  useLayoutEffect(() => {
    const captured = capturedRef.current;
    capturedRef.current = null;
    const live = liveRef.current;
    const leaving = leavingRef.current;
    if (!live || !leaving || !captured || captured.offer !== offer || captured.step === step || duration <= 0) return;

    const options = { duration, easing: pwaStandardEasing(live), fill: "both" } as const;
    const incoming = live.animate([{ opacity: captured.incomingOpacity }, { opacity: 1 }], options);
    incoming.onfinish = () => incoming.cancel();

    const { snapshot, outgoingOpacity } = captured;
    let outgoing: Animation | undefined;
    if (outgoingOpacity > 0) {
      leaving.append(snapshot);
      outgoing = snapshot.animate([{ opacity: outgoingOpacity }, { opacity: 0 }], options);
      outgoing.onfinish = () => snapshot.remove();
    }
    return () => {
      incoming.cancel();
      outgoing?.cancel();
      snapshot.remove();
    };
  }, [duration, offer, step]);

  return <div className="pwa-onboarding-stage" data-step={step}>
    <div key={step} className="pwa-onboarding-step" ref={liveRef}>{children}</div>
    <div className="pwa-onboarding-leaving" ref={leavingRef} inert aria-hidden="true" />
  </div>;
}
