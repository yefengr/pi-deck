type Writer = (write: () => Promise<void>) => Promise<boolean>;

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

/** Serializes merge/replace writes and skips work superseded before execution. */
export function enqueueTimelinePersistence(
  owner: object,
  epoch: number,
  operation: () => Promise<void>,
): Promise<boolean> {
  const state = stateFor(owner);
  const previous = state.tail;
  const result = previous
    .catch(() => undefined)
    .then(async () => {
      if (state.epoch !== epoch) return false;
      if (state.writer) return state.writer(operation);
      await operation();
      return true;
    });
  state.tail = result.then(() => undefined, () => undefined);
  return result;
}
