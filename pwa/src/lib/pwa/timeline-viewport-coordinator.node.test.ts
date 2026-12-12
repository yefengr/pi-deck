import { describe, expect, test } from "vitest";
import { TimelineViewportCoordinator, type ViewportLayout, type ViewportMotion, type ViewportTrace } from "./timeline-viewport-coordinator";

function fixture(trace?: (entry: ViewportTrace) => void, tracing = () => true) {
  let top = 0;
  let bottom = 100;
  let animate = true;
  let reply: { row: string; streaming: boolean } | null = null;
  let replyHeight = 100;
  let replyStreaming = true;
  let replyConnected = true;
  let tailSpace = 0;
  let finishes = 0;
  let starts = 0;
  let advances = 0;
  let measures = 0;
  let now = 0;
  const samples: number[] = [];
  let reenter: (() => void) | null = null;
  let anchorAvailable = true;
  let anchorShift = 0;
  let finishShift = 0;
  /** 收起保持期间保留的可达位置：模拟临时补偿让该位置在自然范围之外仍可滚到。 */
  let reach = 0;
  const holds: { from: number; reserve: number; extends: number; released: boolean; lift?: { distance: number; duration: number } }[] = [];
  const restored: number[] = [];
  const activityOrigins: number[] = [];
  const writes: number[] = [];
  const smooths: boolean[] = [];
  const frames = new Map<number, (now: number) => void>();
  const late: ((now: number) => void)[] = [];
  let next = 0;
  const motion = (target = () => bottom): ViewportMotion => {
    starts += 1;
    let start: number | null = null;
    return { advance(now) { advances += 1; samples.push(now); start ??= now; return { top: now - start >= 160 ? target() : (top + target()) / 2, finished: now - start >= 160 }; }, finish() { finishes += 1; anchorShift += finishShift; } };
  };
  /** 与真实保持过渡同构：收起期间原位不动；release 后平滑移到目标，否则等内容填满。 */
  const holdMotion = (from: number, target: () => number, duration: number, record: (typeof holds)[number]) => {
    starts += 1;
    reach = from;
    let start: number | null = null;
    let releaseAt: number | null = null;
    let current = from;
    return {
      advance(time: number) {
        advances += 1; samples.push(time); start ??= time;
        if (time - start < duration) return { top: current, finished: false };
        if (!record.released) return { top: current, finished: bottom >= current };
        releaseAt ??= time;
        const finished = time - releaseAt >= 160;
        current = finished ? target() : (current + target()) / 2;
        return { top: current, finished };
      },
      finish() { finishes += 1; reach = 0; },
      release() { record.released = true; },
      track(top: number) { current = top; if (bottom >= top) { reach = 0; return true; } reach = top; return false; },
      extend(reserve: number, nextDuration: number, live: boolean) {
        record.extends += 1; record.reserve += reserve; record.released = !live;
        start = null; duration = nextDuration;
      },
    };
  };
  const layout: ViewportLayout<number, number> = {
    // 与真实布局一致：收起保持暂留的空白计入物理滚动底部，同时作为补偿量单独报告。
    measure: () => {
      measures += 1;
      const physical = Math.max(bottom, reach);
      return { top, bottom: physical, height: physical + 50, animate, tailSpace, compensation: physical - bottom, tailReply: reply };
    }, top: () => top,
    scroll(value, smooth) { writes.push(value); smooths.push(smooth); top = Math.min(Math.max(bottom, reach), value); reenter?.(); },
    captureSend: () => top, send: () => motion(), activity: (from, target) => {
      activityOrigins.push(from); return motion(() => target(layout.measure()));
    },
    hold: (from, target, duration, reserve, lift) => {
      const record = { from, reserve, extends: 0, released: false, ...(lift ? { lift } : {}) };
      holds.push(record);
      return holdMotion(from, () => target(layout.measure()), duration, record);
    },
    captureAnchor: () => top - anchorShift, restoreAnchor: (anchor) => {
      if (!anchorAvailable) return false;
      restored.push(anchor); top = Math.min(Math.max(bottom, reach), anchor + anchorShift); reenter?.(); return true;
    },
  };
  Object.assign(layout, { captureReply: () => reply ? { sample: () => replyConnected ? { height: replyHeight, streaming: replyStreaming } : null } : null });
  const core = new TimelineViewportCoordinator({ now: () => now,
    request(callback) { const id = ++next; frames.set(id, callback); late.push(callback); return id; },
    cancel(id) { frames.delete(id); },
  }, () => {}, trace, tracing);
  core.bind(layout);
  return { core, layout, writes, smooths, frames, late, restored, activityOrigins, samples, holds,
    setNow(value: number) { now = value; },
    setAnchorAvailable(value: boolean) { anchorAvailable = value; },
    shiftAnchor(value: number) { anchorShift = value; },
    shiftOnFinish(value: number) { finishShift = value; },
    step(value = now) { now = value; const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach((callback) => callback(now)); },
    setBottom(value: number) { bottom = value; }, setTop(value: number) { top = value; },
    setTailSpace(value: number) { tailSpace = value; },
    growReply(value: number) { replyHeight += value; bottom += value; },
    stopReply() { replyStreaming = false; },
    disconnectReply() { replyConnected = false; },
    stream(value: { row: string; streaming: boolean } | null = { row: "reply", streaming: true }) { reply = value; },
    reduce() { animate = false; }, allowMotion() { animate = true; }, reenter(callback: () => void) { reenter = callback; },
    get finishes() { return finishes; }, get starts() { return starts; }, get advances() { return advances; },
    get measures() { return measures; },
  };
}

describe("manual scroll ownership", () => {
  test("engage then interrupt cancels a running glide and rejects its old RAF", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.setBottom(130); f.core.notify("commit"); f.step(16); f.step(32);
    const at = f.layout.top();
    const stale = [...f.frames.values()];
    f.core.engage(); f.core.interrupt();
    expect(f.core.state.following).toBe(false);
    f.setBottom(160); f.core.notify("commit");
    stale.forEach(run => run(1000));
    expect(f.layout.top()).toBe(at);
  });

  test("downward takeover is accepted before a send receipt can write its old target", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.followOwnSend(f.core.captureOwnSend());
    f.setBottom(200); f.core.notify("commit");
    const before = f.writes.length;
    f.core.engage(); f.setTop(160); f.core.scroll(false);
    expect(f.layout.top()).toBe(160);
    expect(f.writes).toHaveLength(before);
    // 向下未到底不是回看：跟随保留，输入静止后从用户位置接上。
    expect(f.core.state.following).toBe(true);
  });

  test("a downward drag that has not caught up with growth keeps following and resumes after idle", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.core.touch(true);
    f.setBottom(300); f.core.notify("commit");
    expect(f.layout.top()).toBe(100);
    f.setTop(150); f.core.scroll(false);
    expect(f.core.state.following).toBe(true);
    f.core.touch(false);
    f.setNow(1000); f.step(1000);
    expect(f.layout.top()).toBe(300);
  });

  test("growth during the momentum after a return to the bottom does not end following again", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.core.engage(); f.setTop(40); f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
    f.core.engage(); f.setTop(100); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
    // 惯性收尾期间新输出到达：位置仍在向下，只是还没追上新的底部。
    f.setBottom(130); f.core.notify("commit");
    f.setTop(104); f.core.scroll(false);
    expect(f.core.state.following).toBe(true);
  });

  test("a rubber band settling back from past the bottom is not read as an upward review", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.core.touch(true);
    f.setTop(130); f.core.scroll(true);
    f.setBottom(150); f.core.notify("commit");
    f.setTop(120); f.core.scroll(false);
    expect(f.core.state.following).toBe(true);
  });

  test("a downward interrupt stops a glide without ending following or rewinding the position", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.setBottom(130); f.core.notify("commit"); f.step(16); f.step(32);
    const stale = [...f.frames.values()];
    f.core.engage(); f.core.interrupt("down");
    expect(f.core.state.following).toBe(true);
    const at = f.layout.top();
    const writes = f.writes.length;
    stale.forEach(run => run(1000));
    expect(f.writes).toHaveLength(writes);
    f.setTop(at + 10); f.core.scroll(false);
    f.setNow(1000); f.step(1000);
    expect(f.layout.top()).toBeGreaterThanOrEqual(at + 10);
    expect(f.core.state.following).toBe(true);
  });

  test("an upward interrupt during a glide ends following", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.setBottom(130); f.core.notify("commit"); f.step(16); f.step(32);
    f.core.engage(); f.core.interrupt("up");
    expect(f.core.state.following).toBe(false);
  });

  test.each(["send", "activity", "snap"] as const)("input hold gates the entire %s path", mode => {
    const f = fixture();
    f.core.notify("commit");
    if (mode === "send") f.core.followOwnSend(f.core.captureOwnSend());
    f.core.engage();
    const at = f.layout.top();
    f.setBottom(300);
    f.core.notify(mode === "activity" ? "activity" : "commit", true, mode === "activity" ? 200 : 0);
    f.step(100);
    expect(f.layout.top()).toBe(at);
    expect(f.core.state.following).toBe(true);
  });

  test("two pixels of user review persists through idle, passive bottom and growth until a real return", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.core.engage(); f.setTop(98); f.core.scroll(true);
    expect(f.core.state.following).toBe(false);
    f.setNow(1000); f.setBottom(98); f.core.scroll(true);
    expect(f.core.state.following).toBe(false);
    f.setBottom(200); f.core.notify("commit");
    expect(f.layout.top()).toBe(98);
    f.core.engage(); f.setTop(200); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
  });

  test.each(["send", "activity", "snap", "collapse", "latest"] as const)("touch remains held beyond idle and blocks %s writes", mode => {
    const f = fixture();
    f.core.notify("commit");
    if (mode === "send") f.core.followOwnSend(f.core.captureOwnSend());
    f.core.engage(); f.core.touch(true);
    const at = f.layout.top();
    const count = f.writes.length;
    f.setNow(1000); f.setBottom(300);
    if (mode === "latest") f.core.latest();
    else if (mode === "collapse") f.core.collapse(50, 190, true);
    else f.core.notify(mode === "activity" ? "activity" : "commit", true, mode === "activity" ? 200 : 0);
    f.step(1100);
    expect(f.layout.top()).toBe(at);
    expect(f.writes).toHaveLength(count);
    expect(f.frames.size).toBe(0);
    f.core.touch(false); f.step(1200);
    expect(f.writes).toHaveLength(count);
    f.step(1400); f.step(1600); f.step(1800);
    expect(f.core.state.following).toBe(true);
  });

  test.each([99, 99.5, 100])("a real user return from a two-pixel gap to %spx accepts only bottom rounding tolerance", top => {
    const f = fixture();
    f.core.notify("commit");
    f.core.engage(); f.setTop(98); f.core.scroll(true);
    expect(f.core.state.following).toBe(false);
    f.setTop(top); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
  });

  test("an actual downward return without engage resumes review only at the physical bottom", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.setTop(40); f.core.scroll(false);
    f.core.output("unread");
    f.setNow(1000);
    f.setTop(98); f.core.scroll(true);
    expect(f.core.state.following).toBe(false);
    f.setTop(100); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
    expect(f.core.state.unread).toBe(0);
  });

  test("a passive downward anchor restore receipt at bottom does not resume review", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.setTop(40); f.core.scroll(false);
    f.shiftAnchor(60); f.core.notify("geometry");
    expect(f.layout.top()).toBe(100);
    f.core.scroll(true);
    expect(f.core.state.following).toBe(false);
  });

  test.each([false, true])("bottom overscroll and its return preserve following (engaged=%s)", engaged => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    if (engaged) f.core.engage();
    f.setTop(104); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
    f.setTop(100); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
    f.setTop(-4); f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
    f.setNow(1000); f.setTop(100); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
  });

  test.each([false, true])("a valid send during the idle window retains its owner without consuming held time (touch=%s)", held => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.core.engage();
    if (held) f.core.touch(true);
    const capture = f.core.captureOwnSend();
    expect(capture).not.toBeNull();
    f.core.followOwnSend(capture);
    expect(f.starts).toBe(1);
    f.setBottom(200); f.core.notify("commit");
    const count = f.writes.length;
    f.step(100);
    if (held) {
      f.step(1000);
      expect(f.writes).toHaveLength(count);
      expect(f.samples).toEqual([]);
      f.core.touch(false); f.step(1199);
    }
    expect(f.samples).toEqual([]);
    expect(f.writes).toHaveLength(count);
    const first = held ? 1201 : 201;
    f.step(first);
    expect(f.samples).toEqual([first]);
    expect(f.core.state.mode).toBe("send");
    expect(f.layout.top()).toBeLessThan(200);
    f.step(first + 160);
    expect(f.layout.top()).toBe(200);
  });

  test.each(["reset", "binding"] as const)("%s invalidates a nonnull send capture while following remains enabled", action => {
    const f = fixture();
    f.core.notify("commit");
    const capture = f.core.captureOwnSend();
    expect(capture).not.toBeNull();
    if (action === "reset") f.core.reset();
    else { f.core.bind(null); f.core.bind(f.layout); }
    expect(f.core.state.following).toBe(true);
    f.core.followOwnSend(capture);
    expect(f.starts).toBe(0);
  });

  test("a passive clamp to the bottom inside the input idle window never resumes review", () => {
    const f = fixture();
    f.core.notify("commit");
    f.core.engage(); f.setTop(98); f.core.scroll(true);
    expect(f.core.state.following).toBe(false);
    f.setBottom(50); f.setTop(50); f.core.scroll(true);
    expect(f.core.state.following).toBe(false);
    f.setNow(1000); f.setBottom(200); f.core.notify("commit");
    expect(f.core.state.following).toBe(false);
    expect(f.layout.top()).toBeLessThan(200);
  });

  test("continued downward input at the real bottom does not reuse a consumed motion interruption", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.setBottom(130); f.core.notify("commit"); f.step(16); f.step(32);
    f.core.engage(); f.core.interrupt();
    f.setTop(130); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
    f.core.engage(); f.core.interrupt();
    expect(f.core.state.following).toBe(true);
  });

  test("history anchor compensation waits through a touch hold and a new drag replaces the old anchor", () => {
    const f = fixture();
    f.setTop(40); f.core.historyPrepend();
    f.core.engage(); f.core.touch(true);
    const restores = f.restored.length;
    f.shiftAnchor(300); f.setBottom(400); f.core.notify("commit");
    expect(f.layout.top()).toBe(40);
    expect(f.restored).toHaveLength(restores);
    f.setNow(1000); f.core.notify("geometry");
    expect(f.layout.top()).toBe(40);
    f.core.touch(false); f.step(1199);
    expect(f.layout.top()).toBe(40);
    f.step(1201);
    expect(f.layout.top()).toBe(340);
    f.core.engage(); f.setTop(320); f.core.scroll(false);
    f.setNow(1600); f.core.notify("geometry");
    expect(f.layout.top()).toBe(320);
    expect(f.core.state.following).toBe(false);
  });

  test("a capture made before user review cannot reactivate even after Latest", () => {
    const f = fixture();
    f.core.notify("commit");
    const capture = f.core.captureOwnSend();
    f.core.userRead(); f.core.latest();
    f.core.followOwnSend(capture);
    expect(f.starts).toBe(0);
  });
});

test("passive diagnostic target and consumed clocks preserve requests and motion samples", () => {
  const traces: ViewportTrace[] = [];
  const on = fixture((entry) => traces.push(entry));
  const off = fixture(undefined, () => false);
  for (const f of [on, off]) {
    f.core.notify("commit");
    f.core.followOwnSend(f.core.captureOwnSend());
    f.step(100); f.step(116); f.step(132);
  }
  expect(on.writes).toEqual(off.writes);
  expect(on.samples).toEqual(off.samples);
  expect(on.measures).toBe(off.measures);
  const frame = traces.findLast((entry) => entry.reason === "frame")!;
  expect(frame).toMatchObject({ callbackTime: 132, motionTime: 132, effectiveTarget: null });
});

test.each([0, 90])("passive diagnostics keep an explicit target %i distinct from the motion position", (target) => {
  const traces: ViewportTrace[] = [];
  const f = fixture((entry) => traces.push(entry));
  f.core.notify("commit");
  f.layout.send = () => ({ advance: () => ({ top: 20, target, finished: false }), finish() {} });
  f.core.followOwnSend(f.core.captureOwnSend());
  f.step(100);
  expect(traces.findLast((entry) => entry.reason === "frame")).toMatchObject({ effectiveTarget: target, requested: 20, actual: 20 });
});

test("an activity motion without a target never reports its position as an effective target", () => {
  const traces: ViewportTrace[] = [];
  const f = fixture((entry) => traces.push(entry));
  f.core.notify("commit");
  f.setBottom(200);
  f.core.notify("activity", true, 100);
  f.step(100);
  expect(f.activityOrigins).toHaveLength(1);
  expect(traces.findLast((entry) => entry.reason === "frame")).toMatchObject({ mode: "activity", effectiveTarget: null });
});

test("armed signal tracing observes send without adding reading geometry measurements", () => {
  const traces: ViewportTrace[] = [];
  const f = fixture();
  let sampling = false;
  f.core.setDiagnostics((entry) => traces.push(entry), () => true, () => sampling);
  f.core.userRead();
  f.core.notify("geometry");
  expect(f.measures).toBe(0);
  sampling = true;
  f.core.notify("geometry");
  expect(f.measures).toBe(1);
  sampling = false;
  f.core.followOwnSend(f.core.captureOwnSend());
  expect(traces.some((entry) => entry.reason === "send")).toBe(false);
  f.core.reset();
  f.core.followOwnSend(f.core.captureOwnSend());
  expect(traces.some((entry) => entry.reason === "send")).toBe(true);
});

test("explicit latest trace never reuses an earlier consumed motion clock", () => {
  const traces: ViewportTrace[] = [];
  const f = fixture((entry) => traces.push(entry));
  f.core.notify("commit");
  f.core.followOwnSend(f.core.captureOwnSend());
  f.step(100);
  expect(traces.at(-1)).toMatchObject({ reason: "frame", motionTime: 100 });
  const samples = [...f.samples];
  f.core.latest();
  expect(traces.at(-1)).toMatchObject({ reason: "latest", motionTime: null, callbackTime: null });
  expect(f.samples).toEqual(samples);
});

describe("TimelineViewportCoordinator", () => {
  test("activity borrows tail space and native logical-target receipts never end following", () => {
    const f = fixture();
    f.setTailSpace(80); f.core.notify("commit");
    f.setBottom(156); f.core.notify("activity", true, 56);
    expect(f.layout.top()).toBe(100);
    expect(f.starts).toBe(0);
    for (let i = 0; i < 3; i++) f.core.scroll(false);
    expect(f.core.state.following).toBe(true);
    f.core.notify("commit"); f.core.notify("geometry");
    f.core.output("reply"); f.step(200);
    expect(f.layout.top()).toBe(100);
    f.setBottom(196); f.core.notify("commit");
    expect(f.layout.top()).toBe(140);
    f.setTop(120); f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
  });

  /** 逐帧推进直到不再预约动画帧，返回每帧后的位置。 */
  function glideFrames(f: ReturnType<typeof fixture>, from: number, limit = 60): number[] {
    const tops: number[] = [];
    for (let frame = 1; frame <= limit && f.frames.size > 0; frame += 1) {
      f.step(from + frame * 16);
      tops.push(f.layout.top());
    }
    return tops;
  }

  test("following glides small reply growth frame by frame and snaps other or large growth", () => {
    const f = fixture();
    f.core.notify("commit");
    // 用户消息、工具或回执等非回复增长仍瞬时贴底。
    f.setBottom(110); f.core.notify("commit");
    expect(f.layout.top()).toBe(110);
    // 回复增长（含首次出现）不在同步提交中跳到底部，由后续动画帧推进。
    f.stream(); f.setBottom(140); f.core.notify("commit");
    expect(f.layout.top()).toBe(110);
    const tops = glideFrames(f, 0);
    expect(tops.length).toBeGreaterThan(4);
    expect(tops.at(-1)).toBe(140);
    tops.slice(1).forEach((top, index) => expect(top).toBeGreaterThanOrEqual(tops[index]));
    expect(f.smooths.every((smooth) => !smooth)).toBe(true);
    expect(f.frames.size).toBe(0);
    // 超过一屏或减少动态效果时瞬时贴底。
    f.setBottom(200); f.core.notify("commit");
    expect(f.layout.top()).toBe(200);
    f.reduce(); f.setBottom(210); f.core.notify("commit");
    expect(f.layout.top()).toBe(210);
    expect(f.core.state.following).toBe(true);
  });

  test("retargeting mid-glide keeps the current velocity instead of restarting from rest", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.setBottom(130); f.core.notify("commit");
    const tops = [f.layout.top()];
    for (let frame = 1; frame <= 4; frame += 1) { f.step(frame * 16); tops.push(f.layout.top()); }
    const before = tops[4] - tops[3];
    f.setBottom(150); f.core.notify("commit");
    f.step(5 * 16);
    expect(before).toBeGreaterThan(1);
    expect(f.layout.top() - tops[4]).toBeGreaterThanOrEqual(before);
  });

  test("a settle mid-glide keeps following when the last programmatic write reports back", () => {
    const f = fixture();
    // 运行中的过程组与流式回复同样声明为实时末尾行。
    f.stream({ row: "process", streaming: true }); f.core.notify("commit");
    f.setBottom(130); f.core.notify("commit");
    f.step(16); f.step(32);
    const midway = f.layout.top();
    expect(midway).toBeGreaterThan(100);
    expect(midway).toBeLessThan(130);
    // 窗口尺寸变化在逐帧接续途中触发 settle；上一次写入的原生 scroll 随后才到达，不能被当成回看。
    f.core.settle("viewport-resize");
    f.core.scroll(false);
    expect(f.core.state.following).toBe(true);
    // 之后真正的用户滚动落点不同，仍按回看处理。
    f.setTop(midway - 40); f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
  });

  test("only live replies glide: a streamed row keeps gliding through formal takeover, history replies snap", () => {
    const f = fixture();
    // 直接到达或历史加载的正式回复不平滑。
    f.stream({ row: "history", streaming: false }); f.core.notify("commit");
    f.setBottom(120); f.core.notify("commit");
    expect(f.layout.top()).toBe(120);
    // 流式中的同一行被正式版本接管后，结尾增长仍逐帧接续。
    f.stream({ row: "reply", streaming: true }); f.setBottom(130); f.core.notify("commit");
    expect(f.layout.top()).toBe(120);
    expect(glideFrames(f, 0).at(-1)).toBe(130);
    f.stream({ row: "reply", streaming: false }); f.setBottom(150); f.core.notify("commit");
    expect(f.layout.top()).toBe(130);
    expect(glideFrames(f, 2000).at(-1)).toBe(150);
    // 另一条非流式回复接替末尾时瞬时。
    f.stream({ row: "next", streaming: false }); f.setBottom(170); f.core.notify("commit");
    expect(f.layout.top()).toBe(170);
  });

  test("viewport height changes snap even while the reply grows", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    // 输入区回缩等改变可视高度：height - bottom 由 50 变为 40。
    f.layout.measure = (original => () => { const geometry = original(); return { ...geometry, height: geometry.bottom + 40 }; })(f.layout.measure.bind(f.layout));
    f.setBottom(120); f.core.notify("commit");
    expect(f.layout.top()).toBe(120);
  });

  test("any input pauses reply following without writing until scrolling has been idle", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.setBottom(130); f.core.notify("commit"); f.step(16); f.step(32);
    const stopped = f.layout.top();
    expect(stopped).toBeGreaterThan(100);
    f.core.engage();
    f.setBottom(140); f.core.notify("commit"); f.step(48); f.step(64);
    expect(f.layout.top()).toBe(stopped);
    // 暂停期内向上的用户滚动（惯性或拖动）是回看，并顺延暂停；向下未到底见下方的接续用例。
    f.setNow(150); f.setTop(stopped - 2); f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
    f.setNow(300); f.core.notify("commit"); f.step(316);
    expect(f.layout.top()).toBe(stopped - 2);
    // 静止只释放暂停，不恢复已被用户接管的阅读意图。
    glideFrames(f, 360);
    expect(f.layout.top()).toBe(stopped - 2);
    f.core.engage(); f.setTop(140); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
  });

  test("a send transition chases a target that grows near its end instead of jumping", () => {
    const f = fixture();
    f.core.notify("commit");
    // 发送过程只拥有输入区尺寸并报告目标；滚动由协调器平滑追赶。
    let start: number | null = null;
    let finished = 0;
    f.layout.send = () => ({
      advance(now) { start ??= now; return { top: f.layout.top(), finished: now - start >= 160, target: f.layout.measure().bottom }; },
      finish() { finished += 1; },
    });
    const capture = f.core.captureOwnSend();
    f.setBottom(150);
    f.core.followOwnSend(capture);
    const tops = [f.layout.top()];
    for (let frame = 1; frame <= 40 && f.frames.size > 0; frame += 1) {
      // 过渡末段 Working 出现，目标增加 56px。
      if (frame === 7) f.setBottom(206);
      f.step(frame * 16);
      tops.push(f.layout.top());
    }
    const deltas = tops.slice(1).map((top, index) => top - tops[index]!);
    expect(tops.at(-1)).toBe(206);
    expect(Math.max(...deltas)).toBeLessThan(20);
    deltas.forEach((delta) => expect(delta).toBeGreaterThanOrEqual(0));
    expect(finished).toBe(1);
  });

  test.each([16, 33])("send completion hands its glide to remaining displayed reply growth (%ims)", frameMs => {
    const f = fixture();
    f.core.notify("commit"); f.stream();
    f.setBottom(130); f.core.notify("commit"); f.step(frameMs); f.step(frameMs * 2);
    const beforeSend = f.layout.top();
    // 捕获仍在显示的回复；用户行接替末尾不能使探针失效。
    let start: number | null = null;
    f.layout.send = () => ({
      advance(now) { start ??= now; return { top: f.layout.top(), target: f.layout.measure().bottom, finished: now - start >= 160 }; },
      finish() { f.setBottom(f.layout.measure().bottom + 8); },
    });
    f.core.followOwnSend(f.core.captureOwnSend());
    f.stream(null); f.setBottom(160); f.core.notify("commit");
    expect(f.layout.top()).toBe(beforeSend);
    f.step(frameMs * 3);
    expect(f.layout.top()).toBeGreaterThan(beforeSend); // 承接原速度，不能从静止重新起步。
    let time = frameMs * 3;
    for (let frame = 0; frame < 120 && f.core.state.mode === "send"; frame += 1) { time += frameMs; f.step(time); }
    expect(f.core.state.mode).not.toBe("send");
    const released = f.layout.top();
    expect(released).toBeLessThan(f.layout.measure().bottom);
    f.growReply(20); f.core.notify("commit");
    expect(f.layout.top()).toBe(released); // 完成后的下一次增长不能补完剩余距离。
    time += frameMs; f.step(time);
    expect(f.layout.top()).toBeGreaterThan(released);
    expect(f.layout.top()).toBeLessThan(f.layout.measure().bottom);
    f.stopReply();
    expect(glideFrames(f, time).at(-1)).toBe(f.layout.measure().bottom);
    f.setBottom(f.layout.measure().bottom + 10); f.core.notify("commit");
    expect(f.layout.top()).toBe(f.layout.measure().bottom); // 收尾后普通新行不 smooth。
  });

  test.each([10, 100])("old partial does not smooth an unrelated new row of %ipx", growth => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.core.followOwnSend(f.core.captureOwnSend());
    f.stream(null); f.core.notify("commit"); f.step(160); glideFrames(f, 160);
    f.setBottom(f.layout.measure().bottom + growth); f.core.notify("commit");
    expect(f.layout.top()).toBe(f.layout.measure().bottom);
    expect(f.frames.size).toBe(0);
  });

  test("stationary reply continuity does not intercept a blank-area tap", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.core.followOwnSend(f.core.captureOwnSend());
    f.stream(null); f.core.notify("commit"); f.step(160); glideFrames(f, 160);
    expect(f.frames.size).toBe(0);
    f.core.interrupt();
    expect(f.core.state.following).toBe(true);
    f.growReply(20); f.core.notify("commit");
    expect(f.layout.top()).toBeLessThan(f.layout.measure().bottom);
    expect(glideFrames(f, 1000).at(-1)).toBe(f.layout.measure().bottom);
  });

  test.each(["input", "user", "details", "reset", "bind", "hidden", "reduce", "viewport-resize", "disconnect", "stop"] as const)("%s releases the captured reply probe", action => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.core.followOwnSend(f.core.captureOwnSend());
    f.stream(null); f.core.notify("commit"); f.step(160); glideFrames(f, 160);
    if (action === "input") { f.core.followOwnSend(f.core.captureOwnSend()); f.core.input(); }
    else if (action === "user") f.core.userRead();
    else if (action === "details") f.core.details(true);
    else if (action === "reset") f.core.reset();
    else if (action === "bind") f.core.bind({ ...f.layout });
    else if (action === "disconnect") f.disconnectReply();
    else if (action === "stop") { f.stopReply(); f.core.notify("commit"); }
    else f.core.settle(action);
    f.core.notify("commit"); glideFrames(f, 1000);
    const before = f.layout.top();
    f.growReply(20); f.core.notify("commit");
    expect(f.layout.top()).toBe(action === "user" || action === "details" ? before : f.layout.measure().bottom);
  });

  test("reply continuity never relaxes the screen-distance limit after convergence", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.core.followOwnSend(f.core.captureOwnSend());
    f.stream(null); f.core.notify("commit"); f.step(160); glideFrames(f, 160);
    f.growReply(100); f.core.notify("commit");
    expect(f.layout.top()).toBe(f.layout.measure().bottom);
  });

  test("activity completion retains the moving reply's velocity and clock", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.setBottom(140); f.core.notify("commit"); f.step(16); f.step(32); f.step(48);
    f.layout.activity = () => ({ advance: () => ({ top: f.layout.top(), finished: true }), finish() {} });
    f.core.notify("activity", true, 40);
    const at = f.layout.top();
    f.step(64);
    expect(f.layout.top() - at).toBeGreaterThan(1);
  });

  test("explicit input during a follow glide ends following at the current position", () => {
    const f = fixture();
    f.stream(); f.core.notify("commit");
    f.setBottom(130); f.core.notify("commit"); f.step(16); f.step(32); f.step(48);
    const at = f.layout.top();
    expect(at).toBeGreaterThan(100);
    expect(at).toBeLessThan(130);
    f.core.interrupt();
    expect(f.core.state.following).toBe(false);
    f.step(64); f.setBottom(160); f.core.notify("commit"); f.step(80);
    expect(f.layout.top()).toBe(at);
  });

  test.each([2, 8, 20])("scrolling down %ipx into borrowed space preserves follow without snapping back", (distance) => {
    const f = fixture();
    f.setTailSpace(80); f.core.notify("commit");
    f.setBottom(156); f.core.notify("activity", true, 56);
    f.setTop(100 + distance); f.core.scroll(false);
    expect(f.core.state.following).toBe(true);
    f.core.notify("commit");
    expect(f.layout.top()).toBe(100 + distance);
    f.setTop(96 + distance); f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
  });

  test("Reduced Motion Latest is ready for activity before another content commit", () => {
    const f = fixture();
    f.setTailSpace(80); f.reduce(); f.core.latest();
    expect(f.layout.top()).toBe(100);
    f.core.scroll(true);
    f.setBottom(156); f.core.notify("activity", true, 56);
    expect(f.layout.top()).toBe(100);
    expect(f.core.state.following).toBe(true);
    expect(f.starts).toBe(0);
    f.core.notify("commit");
    expect(f.layout.top()).toBe(100);
  });

  test("activity scrolls only the deficit and keeps its effective target through handoff", () => {
    const f = fixture();
    f.setTailSpace(80); f.core.notify("commit");
    f.setBottom(300); f.core.notify("activity", true, 200);
    expect(f.starts).toBe(1);
    expect(f.layout.top()).toBe(160);
    f.step(160); f.step(200);
    expect(f.layout.top()).toBe(220);
    expect(f.finishes).toBe(1);
    f.core.scroll(false); f.core.scroll(false);
    expect(f.core.state.following).toBe(true);
    expect(f.frames.size).toBe(0);
  });

  test("a Working removal keeps the running glide instead of starting a 160ms catch-up", () => {
    const f = fixture();
    // 放大可视高度，让 200px 的回复增长仍走逐帧 glide 而不是一屏瞬贴。
    const measure = f.layout.measure;
    f.layout.measure = () => ({ ...measure(), height: measure().bottom + 400 });
    f.setTailSpace(80); f.core.notify("commit");
    f.stream(); f.setBottom(300); f.core.notify("commit");
    f.step(16); f.step(32);
    const lagging = f.layout.top();
    expect(lagging).toBeLessThan(200);
    const origins = f.activityOrigins.length;
    // 内容收缩后目标仍在当前位置下方：不重建活动运动，保留已借留白。
    f.setBottom(280); f.core.notify("activity", true, 0);
    expect(f.activityOrigins).toHaveLength(origins);
    expect(f.core.state.mode).toBe("follow");
    const tops = glideFrames(f, 32);
    expect(tops.at(-1)).toBe(200);
    expect((f.core as unknown as { tailCredit: number }).tailCredit).toBe(80);
  });

  test("a Working height borrowed during send shortens the send target and survives handoff", () => {
    const f = fixture();
    f.setTailSpace(80); f.core.notify("commit");
    let finished = false;
    f.layout.send = () => ({
      advance: () => ({ top: finished ? 120 : 60, target: 170, finished }),
      finish() {},
    });
    f.core.followOwnSend(f.core.captureOwnSend());
    f.setBottom(170);
    f.core.notify("activity", true, 50);
    f.core.notify("commit");
    f.step(16);
    expect(f.core.state.mode).toBe("send");
    expect(f.writes.at(-1)).toBeLessThanOrEqual(120);
    finished = true;
    f.step(32);
    glideFrames(f, 32);
    expect(f.layout.top()).toBe(120);
    expect((f.core as unknown as { tailCredit: number }).tailCredit).toBe(50);
    expect(f.activityOrigins).toHaveLength(0);
  });

  test.each(["details", "hidden", "reduce", "viewport-resize"] as const)("%s preserves borrowed space and rejects stale work", (action) => {
    const f = fixture();
    f.setTailSpace(80); f.core.notify("commit");
    f.setBottom(156); f.core.notify("activity", true, 56);
    if (action === "details") { f.core.details(true); f.core.details(false); }
    else { if (action === "reduce") f.reduce(); f.core.settle(action); }
    f.step(200); f.core.notify("commit");
    expect(f.layout.top()).toBe(100);
    expect(f.core.state.following).toBe(true);
  });

  test.each(["latest", "reset", "send", "rebind"] as const)("%s clears old tail credit", (action) => {
    const f = fixture();
    f.setTailSpace(80); f.core.notify("commit");
    f.setBottom(156); f.core.notify("activity", true, 56);
    if (action === "latest") { f.reduce(); f.core.latest(); }
    else if (action === "reset") f.core.reset();
    else if (action === "send") f.core.followOwnSend(f.core.captureOwnSend());
    else f.core.bind({ ...f.layout });
    f.core.notify("commit"); f.step(200); f.step(400);
    expect(f.layout.top()).toBe(156);
    expect(f.core.state.following).toBe(true);
  });

  test("net content shrink returns borrowed space before moving the existing body downward", () => {
    const f = fixture();
    f.setTailSpace(80); f.core.notify("commit");
    f.setBottom(156); f.core.notify("activity", true, 56);
    f.setBottom(144); f.core.notify("commit");
    expect(f.layout.top()).toBe(100);
    f.core.notify("geometry"); f.core.scroll(false);
    expect(f.layout.top()).toBe(100);
    expect(f.core.state.following).toBe(true);
    f.setBottom(180); f.core.notify("commit");
    expect(f.layout.top()).toBe(136);
  });

  test("a smaller current tail budget clamps credit permanently, without borrowing it again", () => {
    const f = fixture();
    f.setTailSpace(80); f.core.notify("commit");
    f.setBottom(156); f.core.notify("activity", true, 56);
    f.setTailSpace(0); f.core.settle("viewport-resize");
    expect(f.layout.top()).toBe(156);
    f.setTailSpace(80); f.core.notify("geometry");
    expect(f.layout.top()).toBe(156);
  });

  test("capture is readonly; only successful activation while following starts motion", () => {
    const f = fixture();
    const capture = f.core.captureOwnSend();
    expect(f.core.state.following).toBe(true);
    expect(f.starts).toBe(0);
    expect(f.writes).toEqual([]);
    f.core.followOwnSend(capture);
    expect(f.core.state.mode).toBe("send");
    expect(f.frames.size).toBe(1);
    expect(f.core.state.following).toBe(true);
  });

  test.each(["commit", "frame"] as const)("send defers its first sample until %s, including no new items fallback", (first) => {
    const f = fixture();
    f.core.followOwnSend(f.core.captureOwnSend());
    expect(f.advances).toBe(0);
    expect(f.writes).toEqual([]);
    expect(f.frames.size).toBe(1);
    if (first === "commit") f.core.notify("commit");
    else f.step(20);
    expect(f.advances).toBe(1);
    expect(f.frames.size).toBe(1);
  });

  test.each(["commit", "geometry", "activity"] as const)("%s initializes motion time; synchronous notices only refresh layout", (first) => {
    const f = fixture();
    f.core.notify("commit");
    f.setNow(20);
    if (first !== "activity") f.core.followOwnSend(f.core.captureOwnSend());
    f.setBottom(150);
    f.setNow(36);
    if (first === "activity") f.core.notify("activity", true, 50);
    else f.core.notify(first);
    f.setNow(52); f.core.notify("commit");
    f.setNow(68); f.core.notify("geometry");
    expect(f.samples).toEqual([36, 36, 36]);
    expect(f.starts).toBe(1);
    expect(f.frames.size).toBe(1);
    f.step(76);
    f.setBottom(200);
    f.setNow(92); f.core.notify("activity", true, 50);
    f.setNow(108); f.core.notify("commit");
    expect(f.samples.slice(-3)).toEqual([76, 76, 76]);
    expect(f.starts).toBe(1);
    f.step(196);
    expect(f.finishes).toBe(1);
    expect(f.layout.top()).toBe(200);
    f.step(212);
    expect(f.frames.size).toBe(0);
  });

  test("a send without a commit initializes on RAF and retains that time for later geometry", () => {
    const f = fixture();
    f.setNow(20); f.core.followOwnSend(f.core.captureOwnSend());
    expect(f.samples).toEqual([]);
    f.step(50);
    f.setNow(66); f.core.notify("geometry");
    expect(f.samples).toEqual([50, 50]);
    f.step(210);
    expect(f.finishes).toBe(1);
  });

  test("a frame timestamp before synchronous initialization cannot move motion time backward", () => {
    const f = fixture();
    f.setNow(100); f.core.followOwnSend(f.core.captureOwnSend()); f.core.notify("commit");
    f.step(96);
    f.step(116);
    f.setNow(132); f.core.notify("geometry");
    expect(f.samples).toEqual([100, 100, 116, 116]);
    f.step(260);
    expect(f.finishes).toBe(1);
  });

  test("a consecutive send starts a new motion time rather than inheriting the prior frame", () => {
    const f = fixture();
    f.setNow(100); f.core.followOwnSend(f.core.captureOwnSend()); f.core.notify("commit");
    f.step(140);
    const stale = [...f.frames.values()];
    f.setNow(200); f.core.followOwnSend(f.core.captureOwnSend());
    f.setNow(216); f.core.notify("commit");
    expect(f.samples.at(-1)).toBe(216);
    const count = f.samples.length;
    stale.forEach(callback => callback(999));
    expect(f.samples).toHaveLength(count);
    f.step(376);
    expect(f.finishes).toBe(2);
  });

  test.each(["input", "user", "details", "reset", "replace", "unmount", "reduce", "hidden", "viewport-resize"] as const)("%s discards the old motion time and rejects its late frames", (exit) => {
    const f = fixture();
    f.setNow(100); f.core.followOwnSend(f.core.captureOwnSend()); f.core.notify("commit");
    f.step(140);
    const stale = [...f.frames.values()];
    if (exit === "input") f.core.input();
    else if (exit === "user") f.core.userRead();
    else if (exit === "details") f.core.details(true);
    else if (exit === "reset") f.core.reset();
    else if (exit === "replace" || exit === "unmount") f.core.bind(exit === "replace" ? { ...f.layout } : null);
    else { if (exit === "reduce") f.reduce(); f.core.settle(exit); }
    f.core.bind(f.layout); f.allowMotion();
    // 新发送不替代阅读意图；先显式恢复，才验证新的尺寸时钟。
    if (exit === "user" || exit === "details") f.core.reset();
    f.setNow(500); f.core.followOwnSend(f.core.captureOwnSend()); f.core.notify("commit");
    expect(f.samples.at(-1)).toBe(500);
    const count = f.samples.length;
    stale.forEach(callback => callback(999));
    expect(f.samples).toHaveLength(count);
    f.setNow(516); f.core.notify("geometry");
    expect(f.samples.at(-1)).toBe(500);
    f.step(660);
    expect(f.core.state.mode).toBe("idle");
    f.step(676);
    f.setBottom(150); f.setNow(800); f.core.notify("activity", true, 50);
    expect(f.samples.at(-1)).toBe(800);
    expect(f.core.state.mode).toBe("activity");
  });

  test.each([false, true])("anchor receipt keeps paused follow through asynchronous scroll (sync=%s)", (sync) => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.core.details(true);
    f.shiftAnchor(80); f.setBottom(300);
    if (sync) f.reenter(() => f.core.scroll(false));
    f.core.notify("geometry");
    expect(f.layout.top()).toBe(180);
    f.core.scroll(false);
    expect(f.core.state).toMatchObject({ following: true, paused: true });
    f.core.details(false);
    expect(f.frames.size).toBe(1);
    f.step();
    expect(f.layout.top()).toBe(300);
  });

  test("anchor receipt does not swallow a different user position or resume an existing reader", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true); f.core.details(true);
    f.shiftAnchor(80); f.setBottom(300); f.core.notify("geometry");
    f.setTop(150); f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
    f.shiftAnchor(100); f.core.notify("geometry"); f.core.scroll(false);
    f.core.details(false);
    expect(f.core.state.following).toBe(false);
    expect(f.frames.size).toBe(0);
  });

  test("failed anchor restore never fabricates a receipt at an unchanged top", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true); f.core.details(true);
    // 先交付 details 进入时成功恢复的回执，再单独验证失败恢复没有伪造新回执。
    f.core.scroll(false);
    expect(f.core.state.following).toBe(true);
    f.setAnchorAvailable(false); f.setBottom(300); f.core.notify("geometry");
    f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
  });

  test("anchor receipt uses the accepted clamped landing", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true); f.core.details(true);
    f.shiftAnchor(500); f.setBottom(300); f.core.notify("geometry");
    expect(f.layout.top()).toBe(300);
    f.core.scroll(false);
    expect(f.core.state).toMatchObject({ following: true, paused: true });
  });

  test("exit preserve records the accepted landing after motion cleanup", () => {
    const f = fixture();
    f.core.notify("commit"); f.core.scroll(true);
    f.core.followOwnSend(f.core.captureOwnSend()); f.core.notify("commit");
    const before = f.layout.top();
    f.setBottom(400); f.shiftOnFinish(80);
    f.core.details(true);
    expect(f.layout.top()).toBe(before + 80);
    f.core.scroll(false);
    expect(f.core.state).toMatchObject({ following: true, paused: true });
    f.core.details(false); f.step();
    expect(f.layout.top()).toBe(400);
  });

  test.each([false, true])("pending scope anchor receipt survives native landing (sync=%s)", (sync) => {
    const f = fixture();
    f.core.restorePosition({ following: false, anchor: 65 });
    if (sync) f.reenter(() => f.core.scroll(false));
    f.core.notify("commit"); f.core.scroll(false);
    expect(f.layout.top()).toBe(65);
    expect(f.core.state.following).toBe(false);
    expect(f.frames.size).toBe(0);
  });

  test("same-height next draft releases owner and guarantees follow without RO", () => {
    const f = fixture();
    f.core.followOwnSend(f.core.captureOwnSend());
    f.core.input();
    expect(f.finishes).toBe(1);
    f.step();
    expect(f.writes.at(-1)).toBe(150);
    expect(f.core.state.mode).toBe("follow");
  });

  test.each(["commit-first", "activity-first"])("activity/content %s uses final net geometry", (order) => {
    const f = fixture();
    f.core.notify("commit");
    // 同次 React 提交的所有 mutation 已完成：等高替换没有中间的 Working 高度。
    f.setBottom(100);
    if (order === "activity-first") f.core.notify("activity");
    f.core.notify("commit");
    if (order === "commit-first") f.core.notify("activity");
    f.step();
    expect(f.starts).toBe(0);
    expect(f.writes).toEqual([150]);
  });

  test("activity starts synchronously without a parent commit and keeps one clock", () => {
    const f = fixture();
    f.core.notify("commit");
    f.setBottom(150);
    f.core.notify("activity", true, 50);
    expect(f.starts).toBe(1);
    expect(f.advances).toBe(1);
    expect(f.core.state.mode).toBe("activity");
    f.core.notify("commit");
    f.core.notify("geometry");
    expect(f.starts).toBe(1);
    expect(f.frames.size).toBe(1);
  });

  test.each([false, true])("activity removal retains the pre-clamp origin after Latest=%s", (latest) => {
    const f = fixture();
    f.core.notify("commit");
    if (latest) { f.core.latest(); f.core.scroll(true); f.step(); }
    f.setBottom(50);
    f.setTop(50);
    f.core.notify("activity");
    expect(f.activityOrigins).toEqual([100]);
    expect(f.advances).toBe(1);
    expect(f.frames.size).toBe(1);
  });

  test("reduced activity corrects its bottom synchronously", () => {
    const f = fixture();
    f.core.notify("commit");
    f.reduce();
    f.setBottom(150);
    f.core.notify("activity");
    expect(f.writes.at(-1)).toBe(200);
    expect(f.starts).toBe(0);
    expect(f.frames.size).toBe(0);
  });

  test("pending scope anchor survives empty and temporary bottom scrolls until history arrives", () => {
    const f = fixture();
    f.core.reset();
    f.setAnchorAvailable(false);
    f.core.restorePosition({ following: false, anchor: 65 });
    f.core.notify("commit", false);
    f.core.scroll(true);
    f.core.notify("commit");
    f.core.scroll(true);
    f.core.scroll(true);
    f.setAnchorAvailable(true);
    f.core.notify("commit");
    expect(f.restored).toContain(65);
    expect(f.layout.top()).toBe(65);
    expect(f.core.state.following).toBe(false);
  });

  test.each(["reset", "latest", "send", "user"])("%s discards a pending scope anchor", (event) => {
    const f = fixture();
    f.setAnchorAvailable(false);
    f.core.restorePosition({ following: false, anchor: 65 });
    if (event === "reset") f.core.reset();
    else if (event === "latest") f.core.latest();
    else if (event === "send") f.core.followOwnSend(f.core.captureOwnSend());
    else f.core.userRead();
    f.setAnchorAvailable(true);
    f.core.notify("commit");
    expect(f.restored).not.toContain(65);
  });

  test("send absorbs Working without restarting and cleans up before handoff", () => {
    const f = fixture();
    f.core.followOwnSend(f.core.captureOwnSend());
    f.setBottom(170);
    f.core.notify("activity");
    f.core.notify("commit");
    expect(f.starts).toBe(1);
    f.step(200);
    expect(f.finishes).toBe(1);
    f.step(201);
    expect(f.layout.top()).toBe(170);
    expect(f.writes.at(-1)).toBe(170);
    expect(f.frames.size).toBe(0);
  });

  test("details closing never overrides a user reading intent; explicit Latest does", () => {
    const f = fixture();
    f.core.details(true);
    f.core.userRead();
    f.core.details(false);
    expect(f.core.state.following).toBe(false);
    f.core.details(true);
    f.core.latest();
    expect(f.core.state.paused).toBe(false);
    expect(f.core.state.following).toBe(true);
  });

  test("reset cancels Latest and late callbacks cannot write", () => {
    const f = fixture();
    f.core.latest();
    f.core.reset();
    const count = f.writes.length;
    f.late.forEach((callback) => callback(200));
    expect(f.writes).toHaveLength(count);
    expect(f.core.state.mode).toBe("idle");
  });

  test.each(["reset", "replace", "unmount"])("%s invalidates capture and old frames", (event) => {
    const f = fixture();
    const capture = f.core.captureOwnSend();
    f.core.output("x");
    if (event === "reset") f.core.reset();
    else f.core.bind(event === "replace" ? { ...f.layout } : null);
    f.core.followOwnSend(capture);
    const count = f.writes.length;
    f.late.forEach((callback) => callback(200));
    expect(f.starts).toBe(0);
    expect(f.writes).toHaveLength(count);
  });

  test("continuous sends release previous motion and invalidate first capture", () => {
    const f = fixture();
    const first = f.core.captureOwnSend();
    f.core.followOwnSend(first);
    f.core.followOwnSend(f.core.captureOwnSend());
    f.core.followOwnSend(first);
    expect(f.starts).toBe(2);
    expect(f.finishes).toBe(1);
    expect(f.frames.size).toBe(1);
  });

  test.each(["reduce", "hidden"])("%s settles and user cancellation rejects late frames", (event) => {
    const f = fixture();
    f.core.followOwnSend(f.core.captureOwnSend());
    if (event === "reduce") f.reduce();
    f.core.settle();
    expect(f.finishes).toBe(1);
    expect(f.writes.at(-1)).toBe(150);
    f.core.userRead();
    const count = f.writes.length;
    f.late.forEach((callback) => callback(200));
    expect(f.writes).toHaveLength(count);
  });

  test("synchronous reentry merges work, never recursively advances", () => {
    const f = fixture();
    f.reenter(() => f.core.notify("geometry"));
    f.core.followOwnSend(f.core.captureOwnSend());
    f.core.notify("commit");
    expect(f.advances).toBe(1);
    expect(f.frames.size).toBe(1);
    f.step(80);
    expect(f.advances).toBe(2);
    expect(f.frames.size).toBe(1);
  });

  test("diagnostic reading samples are enable-gated and retain lifecycle sources", () => {
    const entries: ViewportTrace[] = [];
    let enabled = false;
    const f = fixture((entry) => entries.push(entry), () => enabled);
    f.core.userRead();
    f.core.notify("geometry");
    expect(f.measures).toBe(0);
    expect(entries).toEqual([]);
    enabled = true;
    f.core.notify("geometry");
    expect(entries.at(-1)).toMatchObject({ reason: "geometry", following: false });
    expect(f.measures).toBe(1);
    for (const reason of ["hidden", "reduce", "viewport-resize"] as const) {
      f.core.settle(reason);
      expect(entries.at(-1)?.reason).toBe(reason);
    }
  });

  test("receipt uses accepted clamped top; ordinary body output never creates motion", () => {
    const f = fixture();
    f.core.notify("commit");
    f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
    f.setBottom(220);
    f.core.notify("commit");
    expect(f.starts).toBe(0);
    expect(f.writes.at(-1)).toBe(270);
  });

  /** 读到第 50px 时请求更早记录，前插 400px 后锚点恢复到 450。 */
  function prependedReader() {
    const f = fixture();
    f.setBottom(1000); f.setTop(50);
    f.core.historyPrepend();
    f.shiftAnchor(400); f.setBottom(1400);
    f.core.notify("commit");
    return f;
  }

  test("a history prepend overridden back to the top without new input is restored again", () => {
    const f = prependedReader();
    expect(f.layout.top()).toBe(450);
    f.setTop(0); f.core.scroll(false);
    expect(f.layout.top()).toBe(450);
    expect(f.core.state.following).toBe(false);
    // 再次恢复产生的原生回执照常吸收，不被当作回看。
    f.core.scroll(false);
    f.setTop(0); f.core.scroll(false);
    expect(f.layout.top()).toBe(450);
  });

  test("new input or an expired window hands the position back to the user", () => {
    const engaged = prependedReader();
    engaged.core.scroll(false);
    engaged.core.engage();
    engaged.setTop(0); engaged.core.scroll(false);
    expect(engaged.layout.top()).toBe(0);

    const expired = prependedReader();
    expired.setNow(1001);
    expired.setTop(0); expired.core.scroll(false);
    expect(expired.layout.top()).toBe(0);
  });

  test.each(["commit", "scroll", "output", "details"] as const)("a short list reclaims follow on %s without unread output", (reason) => {
    const f = fixture(undefined, () => false);
    f.core.userRead();
    f.core.output("while long");
    if (reason === "details") f.core.details(true);
    const measures = f.measures;
    f.setBottom(0);
    f.core.notify("geometry");
    expect(f.measures).toBe(measures);
    expect(f.core.state).toMatchObject({ following: false, unread: 1 });
    if (reason === "commit") f.core.notify("commit");
    if (reason === "scroll") f.core.scroll(true);
    if (reason === "output") f.core.output("while short");
    if (reason === "details") f.core.details(false);
    expect(f.core.state).toMatchObject({ following: true, unread: 0 });
  });

  test("filling a list shorter than one screen keeps following and lands at the new bottom", () => {
    const f = fixture();
    f.setBottom(0);
    f.core.notify("commit");
    f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
    f.core.historyPrepend();
    expect(f.core.state.following).toBe(true);
    f.setBottom(300);
    f.core.notify("commit");
    expect(f.core.state.following).toBe(true);
    expect(f.layout.top()).toBe(300);
  });

  test("only a history prepend that actually moved the reader arms the guard", () => {
    const unmoved = fixture();
    unmoved.setBottom(1000); unmoved.setTop(50);
    unmoved.core.historyPrepend();
    unmoved.core.notify("commit");
    unmoved.setTop(0); unmoved.core.scroll(false);
    expect(unmoved.layout.top()).toBe(0);

    const ordinary = fixture();
    ordinary.setBottom(1000); ordinary.setTop(50);
    ordinary.core.userRead();
    ordinary.shiftAnchor(400); ordinary.setBottom(1400);
    ordinary.core.notify("commit");
    ordinary.setTop(0); ordinary.core.scroll(false);
    expect(ordinary.layout.top()).toBe(0);
  });

  test("an ordinary commit during the input pause still leaves a reader in place", () => {
    const f = fixture();
    f.setBottom(1000); f.setTop(50);
    f.core.userRead();
    f.core.engage();
    f.shiftAnchor(400); f.setBottom(1400);
    f.core.notify("commit");
    expect(f.layout.top()).toBe(50);
  });

  test("a reading position moved without observed input is kept by the next commit", () => {
    const f = fixture();
    f.setBottom(1000); f.setTop(50);
    f.core.userRead();
    f.setNow(1000);
    f.setTop(300); f.core.scroll(false);
    f.setBottom(1100); f.core.notify("commit");
    expect(f.layout.top()).toBe(300);
  });

  test("Latest resets the prepend guard and follows", () => {
    const f = prependedReader();
    f.core.latest();
    expect(f.core.state.following).toBe(true);
    f.setTop(0); f.core.scroll(false);
    expect(f.layout.top()).toBe(0);
    expect(f.core.state.following).toBe(false);
  });

  test("a long Latest jumps to one screen above the bottom before smoothing the rest", () => {
    const f = fixture();
    f.setBottom(1000); f.setTop(0);
    f.core.userRead();
    f.reenter(() => f.core.scroll(false));
    f.core.latest();
    // 假布局视口高 50：先瞬时到 950，再平滑到可滚动的底部 1000（平滑写入按已测量范围夹取）；中途同步回执不能退出跟随。
    expect(f.writes.slice(-2)).toEqual([950, 1000]);
    expect(f.core.state).toMatchObject({ following: true, mode: "follow" });
  });

  test("a tap that stops Latest midway finishes the trip with Latest's motion after idle", () => {
    const f = fixture();
    f.setBottom(1000); f.setTop(0);
    f.core.userRead();
    f.core.latest();
    // 浏览器的平滑滚动走到一半时被轻点停住。
    f.setTop(500);
    f.core.touch(true); f.core.touch(false);
    expect(f.core.state.following).toBe(true);
    const before = f.writes.length;
    f.setNow(1000); f.step(1000);
    expect(f.writes.slice(before)).toEqual([950, 1000]);
    expect(f.smooths.slice(before)).toEqual([false, true]);
  });

  test("Latest pressed while a finger holds the list starts its motion once input is idle", () => {
    const f = fixture();
    f.setBottom(1000); f.setTop(0);
    f.core.userRead();
    f.core.touch(true);
    const before = f.writes.length;
    f.core.latest();
    expect(f.writes).toHaveLength(before);
    f.core.touch(false);
    f.setNow(1000); f.step(1000);
    expect(f.writes.slice(before)).toEqual([950, 1000]);
    expect(f.smooths.slice(before)).toEqual([false, true]);
  });

  test("dragging up after stopping Latest cancels the rest of the trip", () => {
    const f = fixture();
    f.setBottom(1000); f.setTop(0);
    f.core.userRead();
    f.core.latest();
    f.setTop(500);
    f.core.engage(); f.core.touch(true); f.core.interrupt("up"); f.core.touch(false);
    expect(f.core.state.following).toBe(false);
    const before = f.writes.length;
    f.setNow(1000); f.step(1000);
    expect(f.writes).toHaveLength(before);
  });

  test("Latest pressed while held without motion lands in one write after idle", () => {
    const f = fixture();
    f.setBottom(1000); f.setTop(0);
    f.reduce();
    f.core.userRead();
    f.core.touch(true);
    const before = f.writes.length;
    f.core.latest();
    f.core.touch(false);
    f.setNow(1000); f.step(1000);
    expect(f.writes.slice(before)).toEqual([1050]);
  });

  test.each([
    ["short distance", 920, true],
    ["reduced motion", 0, false],
  ] as const)("Latest over a %s scrolls in a single write", (_name, top, animate) => {
    const f = fixture();
    f.setBottom(1000); f.setTop(top);
    if (!animate) f.reduce();
    f.core.userRead();
    const before = f.writes.length;
    f.core.latest();
    // 平滑写入按可滚动范围夹取；减少动态效果时的即时写入仍交给浏览器夹取。
    expect(f.writes.slice(before)).toEqual([animate ? 1000 : 1050]);
  });
});

describe("process group collapse hold", () => {
  /** 跟随到底后开始收起，预计收回 50；live 表示本轮仍在运行，随后的输出会填入让出的空间。 */
  function collapsing(live: boolean) {
    const f = fixture();
    f.core.notify("commit");
    expect(f.layout.top()).toBe(100);
    f.core.collapse(50, 190, live);
    return f;
  }

  test.each(["touch", "pointer"])("a %s collapse does not chase the remaining details after input goes idle", input => {
    const f = fixture();
    f.core.notify("commit");
    f.core.details(true);
    f.setBottom(1100);
    f.core.notify("resize");
    f.core.engage();
    if (input === "touch") { f.core.touch(true); f.core.touch(false); }
    f.core.details(false);
    const writes = f.writes.length;
    f.core.collapse(1000, 330, true);
    // 手势保护先结束，明细还在变矮；期间不能追到临时底部再被夹回来。
    for (const [time, bottom] of [[150, 310], [201, 150], [235, 124], [270, 104], [280, 100]] as const) {
      f.setBottom(bottom);
      f.core.notify("resize");
      f.step(time);
      expect(f.layout.top()).toBe(100);
    }
    expect(f.writes).toHaveLength(writes);
    // 已收回全部明细，不必再等兜底超时。
    f.setBottom(160); f.core.notify("commit");
    expect(f.layout.top()).toBe(160);
  });

  test("a group head above the screen is lifted back with the collapse, never further than the space it returns", () => {
    const f = fixture();
    f.core.notify("commit");
    f.core.collapse(50, 190, true, { distance: 30, duration: 140 });
    expect(f.holds[0]).toMatchObject({ from: 100, reserve: 50, lift: { distance: 30, duration: 140 } });
    const capped = fixture();
    capped.core.notify("commit");
    capped.core.collapse(50, 190, true, { distance: 80, duration: 140 });
    expect(capped.holds[0]!.lift).toEqual({ distance: 50, duration: 140 });
    // 组头仍在屏幕内（距离为 0）时维持原规则，不带回。
    const visible = fixture();
    visible.core.notify("commit");
    visible.core.collapse(50, 190, true, { distance: 0, duration: 140 });
    expect(visible.holds[0]!.lift).toBeUndefined();
  });

  test("keeps the head in place through the collapse and resumes following once later output fills the space", () => {
    const f = collapsing(true);
    expect(f.holds).toEqual([{ from: 100, reserve: 50, extends: 0, released: false }]);
    // 收起推进：自然范围缩小，但位置保持不动。
    f.setBottom(50); f.step(16); f.step(100); f.step(220);
    expect(f.layout.top()).toBe(100);
    expect(f.core.state).toMatchObject({ following: true, mode: "activity" });
    // 收起结束后仍等待：正文尚未填满让出的空间。
    f.setBottom(80); f.core.notify("commit"); f.step(300);
    expect(f.layout.top()).toBe(100);
    // 正文越过保持位置后交回普通跟随，平滑追到底部。
    f.setBottom(150); f.core.notify("commit");
    for (let time = 316; time <= 1300; time += 16) f.step(time);
    expect(f.layout.top()).toBe(150);
    expect(f.core.state.following).toBe(true);
    expect(f.finishes).toBe(1);
  });

  test("content added in the collapsing commit does not move the head before the collapse ends", () => {
    const f = fixture();
    f.core.notify("commit");
    // 与浏览器一致：收起通知在同一提交的 DOM 已包含新增内容之后、视口处理该提交之前到达。
    f.setBottom(130);
    f.core.collapse(50, 190, true);
    f.core.notify("commit"); f.step(16); f.step(100);
    expect(f.writes).not.toContain(130);
    expect(f.layout.top()).toBe(100);
    for (let time = 220; time <= 1200; time += 16) f.step(time);
    expect(f.layout.top()).toBe(130);
  });

  test("without later output the space is returned smoothly after the collapse", () => {
    const f = collapsing(false);
    f.setBottom(50); f.step(16); f.step(150);
    expect(f.layout.top()).toBe(100);
    f.step(220); f.step(260);
    const midway = f.layout.top();
    expect(midway).toBeLessThan(100);
    expect(midway).toBeGreaterThan(50);
    f.step(400); f.step(416);
    expect(f.layout.top()).toBe(50);
    expect(f.core.state.following).toBe(true);
  });

  test("the activity slot leaving releases a live hold", () => {
    const f = collapsing(true);
    f.setBottom(80); f.step(16); f.step(220); f.step(300);
    expect(f.layout.top()).toBe(100);
    f.core.notify("activity", true, 0);
    expect(f.holds[0]!.released).toBe(true);
    f.step(316); f.step(500); f.step(516);
    expect(f.layout.top()).toBe(80);
  });

  test("a second collapse during the hold extends it in place", () => {
    const f = collapsing(true);
    f.step(16);
    f.core.collapse(30, 190, true);
    expect(f.holds).toHaveLength(1);
    expect(f.holds[0]).toMatchObject({ extends: 1, reserve: 80, released: false });
    f.setBottom(40); f.step(150); f.step(220);
    expect(f.layout.top()).toBe(100);
  });

  test("a manual expansion during the hold keeps the space until the details fill it, and following resumes it", () => {
    const f = collapsing(true);
    f.setBottom(50); f.step(16); f.step(220);
    f.core.details(true);
    // 暂停期间不结束保持：展开的明细重新填入让出的空间前，空白仍在。
    expect(f.finishes).toBe(0);
    f.step(300);
    expect(f.finishes).toBe(0);
    f.core.details(false);
    expect(f.core.state.mode).toBe("activity");
    f.setBottom(150); f.core.notify("commit");
    for (let time = 316; time <= 1300; time += 16) f.step(time);
    expect(f.finishes).toBe(1);
    expect(f.layout.top()).toBe(150);
  });

  test("a hold kept across a reading pause passes to the reader and ends once content fills it", () => {
    const f = collapsing(true);
    f.setBottom(50); f.step(16);
    f.core.details(true);
    f.core.userRead();
    expect(f.finishes).toBe(0);
    expect(f.layout.top()).toBe(100);
    f.setBottom(120); f.core.notify("commit");
    expect(f.finishes).toBe(1);
  });

  test("an own send during the hold hands the space to the send glide instead of dropping it at once", () => {
    const f = collapsing(true);
    f.setBottom(50); f.step(16); f.step(220); f.step(236);
    expect(f.layout.top()).toBe(100);
    f.core.followOwnSend(f.core.captureOwnSend());
    // 发送接管时不立刻撤掉空白：位置仍可达，随发送滚动逐帧回到自然底部。
    expect(f.finishes).toBe(0);
    expect(f.layout.top()).toBe(100);
    const tops: number[] = [];
    for (let time = 252; time <= 700; time += 16) { f.step(time); tops.push(f.layout.top()); }
    for (let index = 1; index < tops.length; index += 1) expect(tops[index]!).toBeLessThanOrEqual(tops[index - 1]!);
    expect(tops[0]).toBeGreaterThan(50);
    expect(f.layout.top()).toBe(50);
    expect(f.finishes).toBeGreaterThanOrEqual(2);
  });

  test("an upward user input keeps reading and hands the space to the reader instead of dropping it", () => {
    const f = collapsing(true);
    f.step(16);
    f.core.interrupt("up");
    expect(f.finishes).toBe(0);
    expect(f.layout.top()).toBe(100);
    expect(f.core.state.following).toBe(false);
  });

  test("pressing during the hold leaves the head in place and a tap resumes the hold after idle", () => {
    const f = collapsing(true);
    f.setBottom(50); f.step(16);
    f.core.touch(true);
    expect(f.layout.top()).toBe(100);
    expect(f.finishes).toBe(0);
    f.core.touch(false);
    f.setNow(1000); f.step(1000);
    expect(f.core.state).toMatchObject({ following: true, mode: "activity" });
    expect(f.layout.top()).toBe(100);
    // 后续输出填满让出的空间后交回普通跟随。
    f.setBottom(120); f.core.notify("commit");
    for (let frame = 1; frame <= 60 && f.frames.size > 0; frame += 1) f.step(1000 + frame * 16);
    expect(f.finishes).toBe(1);
    expect(f.layout.top()).toBe(120);
  });

  test("scrolling up during the hold shrinks the space with the reader's position until it runs out", () => {
    const f = collapsing(true);
    f.setBottom(50); f.step(16);
    f.core.touch(true);
    f.setTop(70); f.core.scroll(false);
    expect(f.core.state.following).toBe(false);
    expect(f.finishes).toBe(0);
    expect(f.layout.top()).toBe(70);
    f.setTop(40); f.core.scroll(false);
    expect(f.finishes).toBe(1);
    expect(f.layout.top()).toBe(40);
  });

  test("content filling the space while reading ends the hold without writing the position", () => {
    const f = collapsing(true);
    f.setBottom(50); f.step(16);
    f.core.touch(true);
    f.setTop(70); f.core.scroll(false);
    f.core.touch(false);
    const writes = f.writes.length;
    f.setNow(1000); f.setBottom(80); f.core.notify("commit");
    expect(f.finishes).toBe(1);
    expect(f.writes).toHaveLength(writes);
    expect(f.layout.top()).toBe(70);
  });

  test("the activity slot leaving releases a hold the user has taken over", () => {
    const f = collapsing(true);
    f.core.touch(true);
    f.core.notify("activity", true, 0);
    expect(f.holds[0]!.released).toBe(true);
  });

  test.each(["reset", "latest", "bind"] as const)("%s ends a hold the user has taken over", (exit) => {
    const f = collapsing(true);
    f.core.touch(true);
    if (exit === "reset") f.core.reset();
    else if (exit === "latest") f.core.latest();
    else f.core.bind(null);
    expect(f.finishes).toBe(1);
  });

  test("reset ends the hold and no-animation collapses are ignored", () => {
    const reset = collapsing(true);
    reset.core.reset();
    reset.setBottom(130); reset.core.notify("commit");
    expect(reset.layout.top()).toBe(130);
    const reduced = fixture();
    reduced.core.notify("commit");
    reduced.reduce();
    reduced.core.collapse(50, 190, true);
    expect(reduced.holds).toHaveLength(0);
  });

  // 时限设得足够长，忽略或清除只能由入口条件证明，不能靠超时自然结束。
  const LONG = 10_000;

  test("a reading viewport ignores the notice even after following resumes through scrolling back to the bottom", () => {
    const f = fixture();
    f.core.notify("commit");
    f.core.userRead();
    f.core.collapse(50, LONG, true);
    expect(f.holds).toHaveLength(0);
    // 只有真实输入把位置从回看处移到底部才能恢复；被动回执不算。
    f.setTop(80); f.core.scroll(false);
    f.core.engage(); f.setTop(100); f.core.scroll(true);
    expect(f.core.state.following).toBe(true);
    f.setNow(201); f.setBottom(130); f.core.notify("commit"); f.step(216);
    expect(f.layout.top()).toBe(130);
  });

  test("a notice during the own-send transition is ignored after the send finishes", () => {
    const f = fixture();
    f.core.notify("commit");
    f.core.followOwnSend(f.core.captureOwnSend());
    f.core.collapse(50, LONG, true);
    expect(f.holds).toHaveLength(0);
    f.step(100); f.step(300); f.step(316);
    f.setBottom(150); f.core.notify("commit"); f.step(332);
    expect(f.layout.top()).toBe(150);
  });

  test("a notice during an animated Latest is ignored once Latest settles", () => {
    const f = fixture();
    f.core.notify("commit");
    f.core.userRead();
    f.setTop(20);
    f.core.latest();
    f.core.collapse(50, LONG, true);
    expect(f.holds).toHaveLength(0);
    f.step(16); f.step(32);
    f.setBottom(150); f.core.notify("commit"); f.step(48);
    expect(f.layout.top()).toBe(150);
  });

  test.each(["settle", "hidden", "reduce"] as const)("%s ends an active hold", reason => {
    const f = collapsing(true);
    f.step(16);
    expect(f.layout.top()).toBe(100);
    f.core.settle(reason);
    expect(f.finishes).toBe(1);
    f.setBottom(140); f.core.notify("commit"); f.step(32);
    expect(f.layout.top()).toBe(140);
  });
});
