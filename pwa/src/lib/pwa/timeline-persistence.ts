import type { HistoryWriter as Writer } from "./history-cache-record";

type PersistenceState = {
  epoch: number;
  writer?: Writer;
  tail: Promise<void>;
};

const states = new WeakMap<object, PersistenceState>();

function stateFor(owner: object): PersistenceState {
  const existing = states.get(owner);
  if (existing) return existing;
  const state: PersistenceState = { epoch: 0, tail: Promise.resolve() };
  states.set(owner, state);
  return state;
}

export function beginTimelinePersistenceEpoch(owner: object, writer?: Writer): number {
  const state = stateFor(owner);
  state.writer = writer;
  state.epoch += 1;
  return state.epoch;
}

export function currentTimelinePersistenceEpoch(owner: object): number {
  return stateFor(owner).epoch;
}

/** 在接收时捕获写入器，不能等到排队结束再取新握手的代次。 */
export function timelineWriter(owner: object, epoch: number): Writer | undefined {
  const state = stateFor(owner);
  return state.epoch === epoch ? state.writer : undefined;
}

export function enqueueTimelineTask<T>(owner: object, operation: () => Promise<T>): Promise<T> {
  const state = stateFor(owner);
  const result = state.tail.then(operation);
  state.tail = result.then(() => undefined, () => undefined);
  return result;
}

/** Serializes merge/replace writes and skips work superseded before execution. */
export function enqueueTimelinePersistence(
  owner: object,
  epoch: number,
  operation: () => Promise<void>,
  truncate = false,
): Promise<boolean> {
  const state = stateFor(owner);
  return enqueueTimelineTask(owner, async () => {
    if (state.epoch !== epoch) return false;
    if (state.writer) return state.writer(operation, truncate);
    await operation();
    return true;
  });
}
