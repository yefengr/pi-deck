import { flushSync } from "react-dom";
import { expect, test } from "vitest";
import { render } from "vitest-browser-react";
import type { TimelinePending, TimelineRuntimeChange, TimelineScope, TimelineViewItem } from "./timeline-runtime";
import { useFirstOutput, useWaitingForFirstOutput } from "./use-first-output";

const scope: TimelineScope = { deviceId: "device", endpointId: "endpoint", runtimeInstanceId: "runtime", sessionId: "session", leafId: null, selfSenderRef: "self", channelId: "channel" };
const pending: TimelinePending = { kind: "pending", id: "draft", clientRequestId: "draft", requestId: "send", text: "Hello", createdAt: 1, delivery: "pending" };
const turn = { session_id: scope.sessionId, leaf_id: null, group_id: "turn" };
const formal = { ...turn, event_id: "output", event_seq: 2, timestamp: 1 };
const partial = { ...turn, protocol_version: 2, type: "timeline_partial", partial_id: "output", status: "running" } as const;

async function mount() {
  let state!: ReturnType<typeof useFirstOutput>;
  function Harness({ displayed }: { displayed: TimelineViewItem[] }) {
    state = useFirstOutput();
    const waiting = useWaitingForFirstOutput(state.wait, scope, displayed, state.end);
    return <output data-testid="wait">{waiting ? "Working" : "Idle"}</output>;
  }
  const screen = await render(<Harness displayed={[pending]} />);
  return { screen, wait: screen.getByTestId("wait"), start: () => flushSync(() => state.begin(scope, pending)),
    observe: (items: TimelineViewItem[], observedSends?: TimelineRuntimeChange["observedSends"]) =>
      flushSync(() => state.observe({ items, observedSends, committed: [], observed: [], unknown: [] }, scope)),
    show: (item: TimelineViewItem) => screen.rerender(<Harness displayed={[item]} />),
  };
}

const outputs: [string, TimelineViewItem][] = [
  ["a provider error", { kind: "event", event: { ...formal, kind: "provider_error", message: "Provider unavailable" } }],
  ["an empty thinking partial", { kind: "partial", createdAt: 1, partial: { ...partial, kind: "thinking" } }],
  ["an empty thinking block", { kind: "event", event: { ...formal, kind: "assistant", status: "complete", blocks: [{ type: "thinking", text: "" }] } }],
];

test.each(outputs)("releases the wait after displaying %s in the verified turn", async (_name, output) => {
  const app = await mount();
  try {
    app.start();
    app.observe([], [{ scope, clientRequestId: pending.clientRequestId, requestId: pending.requestId, messageId: "message", groupId: turn.group_id }]);
    await expect.element(app.wait).toHaveTextContent("Working");
    await app.show(output);
    await expect.element(app.wait).toHaveTextContent("Idle");
  } finally { await app.screen.unmount(); }
});

test("releases the wait synchronously when the pending item is removed without a formal association", async () => {
  const app = await mount();
  try {
    app.start();
    app.observe([pending]);
    expect(app.wait.element().textContent).toBe("Working");
    app.observe([]);
    expect(app.wait.element().textContent).toBe("Idle");
  } finally { await app.screen.unmount(); }
});
