import { act, useLayoutEffect, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { CopyButton } from "@/components/pwa/copy-button";
import { renderPwa } from "@/test/browser/render";
import { readSafeAreaInsets, useFloatingSafeMiddlewares } from "./safe-area";

const SIDES = ["top", "right", "bottom", "left"] as const;
const VIEWPORT_EVENTS = ["resize", "orientationchange"] as const;

function setSafeAreaCss(top: string, right: string, bottom: string, left: string) {
  const values = { top, right, bottom, left };
  for (const side of SIDES) document.documentElement.style.setProperty(`--pwa-safe-${side}`, values[side]);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const side of SIDES) document.documentElement.style.removeProperty(`--pwa-safe-${side}`);
});

function observeMeasurements() {
  const computedStyle = vi.spyOn(window, "getComputedStyle");
  return () => computedStyle.mock.calls.filter(([element]) => (
    element instanceof HTMLElement && element.style.padding.includes("var(--pwa-safe-top)")
  )).length;
}

function InsetProbe({ onRender }: { onRender?: () => void }) {
  const { shift: { padding } } = useFloatingSafeMiddlewares();
  onRender?.();
  return <div data-safe-area-padding={SIDES.map(side => padding[side]).join(" ")} />;
}

function Probes({ count, onRender }: { count: number; onRender?: () => void }) {
  return Array.from({ length: count }, (_, index) => <InsetProbe key={index} onRender={onRender} />);
}

function expectPadding(count: number, padding: string) {
  const actual = Array.from(document.querySelectorAll("[data-safe-area-padding]"), node => node.getAttribute("data-safe-area-padding"));
  expect(actual).toEqual(Array.from({ length: count }, () => padding));
}

async function commit(change: () => void) {
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  try { await act(async () => { change(); }); }
  finally { environment.IS_REACT_ACT_ENVIRONMENT = previous; }
}

test("many floating controls share real safe-area padding without measuring on further mounts or renders", async () => {
  setSafeAreaCss("calc(7px + 5px)", "18px", "2px", "7px");
  const measurements = observeMeasurements();
  const onRender = vi.fn();
  const initialCount = 48;
  const addedCount = 16;
  let setStep!: (step: number) => void;
  function Harness() {
    const [step, update] = useState(0);
    useLayoutEffect(() => { setStep = update; }, [update]);
    return <>
      <Probes count={initialCount + (step ? addedCount : 0)} onRender={onRender} />
      {Array.from({ length: step ? 5 : 3 }, (_, index) => (
        <CopyButton key={index} text={`Copy ${step}`} label={`Copy ${index + 1}`} />
      ))}
    </>;
  }

  await renderPwa(<Harness />);
  expectPadding(initialCount, "12 18 5 7");
  const initialMeasurements = measurements();
  expect(initialMeasurements).toBeGreaterThanOrEqual(1);
  expect(initialMeasurements).toBeLessThanOrEqual(2);

  await commit(() => setStep(1));
  expectPadding(initialCount + addedCount, "12 18 5 7");
  expect(measurements()).toBe(initialMeasurements);

  onRender.mockClear();
  await commit(() => setStep(2));
  expect(onRender).toHaveBeenCalledTimes(initialCount + addedCount);
  expect(measurements()).toBe(initialMeasurements);
});

test("each viewport event measures once, and only changed insets rerender all consumers", async () => {
  setSafeAreaCss("10px", "11px", "12px", "13px");
  const measurements = observeMeasurements();
  const onRender = vi.fn();
  await renderPwa(<Probes count={3} onRender={onRender} />);
  expectPadding(3, "10 11 12 13");

  const updates = [
    { event: "resize", values: ["1px", "21px", "22px", "23px"], padding: "5 21 22 23" },
    { event: "orientationchange", values: ["30px", "31px", "32px", "0px"], padding: "30 31 32 5" },
  ] as const;
  for (const { event, values: [top, right, bottom, left], padding } of updates) {
    const before = measurements();
    onRender.mockClear();
    setSafeAreaCss(top, right, bottom, left);
    await commit(() => { window.dispatchEvent(new Event(event)); });
    expect(measurements() - before).toBe(1);
    expectPadding(3, padding);
    expect(onRender).toHaveBeenCalledTimes(3);

    onRender.mockClear();
    await commit(() => { window.dispatchEvent(new Event(event)); });
    expect(measurements() - before).toBe(2);
    expect(onRender).not.toHaveBeenCalled();
  }
});

test("the last unmount detaches both listeners and a later mount reads fresh insets", async () => {
  setSafeAreaCss("10px", "11px", "12px", "13px");
  const measurements = observeMeasurements();
  let setCount!: (count: number) => void;
  function Harness() {
    const [count, update] = useState(0);
    useLayoutEffect(() => { setCount = update; }, [update]);
    return <Probes count={count} />;
  }
  await renderPwa(<Harness />);
  const addListener = vi.spyOn(window, "addEventListener");
  const removeListener = vi.spyOn(window, "removeEventListener");
  const registrations = (event: typeof VIEWPORT_EVENTS[number]) => addListener.mock.calls.filter(([type]) => String(type) === event);

  await commit(() => setCount(2));
  expectPadding(2, "10 11 12 13");
  const listeners = VIEWPORT_EVENTS.map(event => {
    const registered = registrations(event);
    expect(registered).toHaveLength(1);
    return registered[0]!;
  });
  await commit(() => setCount(1));
  for (const [type, listener] of listeners) expect(removeListener).not.toHaveBeenCalledWith(type, listener);
  await commit(() => setCount(0));
  for (const [type, listener] of listeners) expect(removeListener).toHaveBeenCalledWith(type, listener);
  const before = measurements();
  setSafeAreaCss("40px", "41px", "42px", "43px");
  for (const event of VIEWPORT_EVENTS) window.dispatchEvent(new Event(event));
  expect(measurements()).toBe(before);

  await commit(() => setCount(2));
  expectPadding(2, "40 41 42 43");
  expect(measurements() - before).toBeGreaterThanOrEqual(1);
  expect(measurements() - before).toBeLessThanOrEqual(2);

  const updates = [
    { event: "resize", bottom: "52px", padding: "40 41 52 43" },
    { event: "orientationchange", bottom: "62px", padding: "40 41 62 43" },
  ] as const;
  for (const { event, bottom, padding } of updates) {
    expect(registrations(event)).toHaveLength(2);
    const beforeEvent = measurements();
    setSafeAreaCss("40px", "41px", bottom, "43px");
    await commit(() => { window.dispatchEvent(new Event(event)); });
    expect(measurements() - beforeEvent).toBe(1);
    expectPadding(2, padding);
  }
});

test("the first subscription picks up a commit-time change and direct reads remain live", async () => {
  setSafeAreaCss("10px", "11px", "12px", "13px");
  function Harness() {
    useLayoutEffect(() => {
      setSafeAreaCss("20px", "21px", "22px", "23px");
    }, []);
    return <InsetProbe />;
  }

  await renderPwa(<Harness />);
  expectPadding(1, "20 21 22 23");
  setSafeAreaCss("30px", "31px", "32px", "33px");
  expect(readSafeAreaInsets()).toEqual({ top: 30, right: 31, bottom: 32, left: 33 });
  expectPadding(1, "20 21 22 23");
});
