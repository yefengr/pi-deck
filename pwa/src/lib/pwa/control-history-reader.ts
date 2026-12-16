import {
  MAX_CONTROL_PAGE_ITEMS,
  sessionHistoryPageSchema,
  type HistoryCheckpoint,
  type SessionHistoryPage,
} from "@pi-deck/protocol/control";
import { PROTOCOL_VERSION } from "@pi-deck/protocol/session";
import { ControlClientError, ControlResponseError } from "../control/control-client";
import { HistoryBudgetExceeded, HistoryReadBudget } from "./history-read-budget";
import { TimelineEventFragmentAssembler } from "./timeline-transfer";

export type HistoryQuery = {
  anchor_seq?: number;
  cursor?: string;
  checkpoint?: HistoryCheckpoint;
};

type PageMetadata = Omit<SessionHistoryPage, "events" | "fragments" | "fragment_cursor">;
type PendingFragment = {
  key: string;
  metadata: PageMetadata;
  eventId: string;
  nextIndex: number;
  cursor?: string;
  cursors: Set<string>;
  assembler: TimelineEventFragmentAssembler;
};
type ActiveRead = { key: string; controller: AbortController; result?: Promise<SessionHistoryPage> };

const metadataFields = [
  "slot_id", "session_id", "snapshot_id", "leaf_id", "head_seq", "start_seq", "end_seq",
  "earlier_cursor", "later_cursor", "checkpoint_match",
] as const;

function copyQuery(query: HistoryQuery): HistoryQuery {
  return {
    ...(query.anchor_seq !== undefined ? { anchor_seq: query.anchor_seq } : {}),
    ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    ...(query.checkpoint !== undefined ? {
      checkpoint: { event_seq: query.checkpoint.event_seq, event_id: query.checkpoint.event_id },
    } : {}),
  };
}

function invalidPage(): Error {
  return new Error("Invalid history page");
}

function parsePage(page: SessionHistoryPage, query: HistoryQuery): SessionHistoryPage {
  const parsed = sessionHistoryPageSchema.safeParse(page);
  if (!parsed.success || (parsed.data.checkpoint_match !== undefined) !== (query.checkpoint !== undefined)) {
    throw invalidPage();
  }
  return parsed.data;
}

function canResume(error: unknown): boolean {
  return error instanceof HistoryBudgetExceeded || (error instanceof ControlClientError
    && !(error instanceof ControlResponseError) && ["timeout", "offline", "busy"].includes(error.code));
}

/** 只读取一个逻辑页；只有未完成事件的有界分片可跨轮保留。 */
export class ControlHistoryReader {
  private pending?: PendingFragment;
  private active?: ActiveRead;
  private disposed = false;

  constructor(private readonly read: (query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>) {}

  readPage(query: HistoryQuery, budget: HistoryReadBudget): Promise<SessionHistoryPage> {
    if (this.disposed) return Promise.reject(new Error("History reader disposed"));
    const original = copyQuery(query);
    const key = JSON.stringify(original);
    if (this.active?.key === key) {
      return this.active.result ?? Promise.reject(new Error("History read already in progress"));
    }
    this.active?.controller.abort();
    if (this.pending?.key !== key) this.clearPending();
    const active: ActiveRead = { key, controller: new AbortController() };
    this.active = active;
    active.result = this.readLogicalPage(original, key, budget, active.controller.signal).catch(error => {
      if (this.active === active && !canResume(error)) this.clearPending();
      throw error;
    }).finally(() => {
      if (this.active === active) this.active = undefined;
    });
    return active.result;
  }

  dispose(): void {
    this.disposed = true;
    this.active?.controller.abort();
    this.active = undefined;
    this.clearPending();
  }

  private async readLogicalPage(
    original: HistoryQuery,
    key: string,
    budget: HistoryReadBudget,
    signal: AbortSignal,
  ): Promise<SessionHistoryPage> {
    while (true) {
      const pending = this.pending;
      if (budget.remainingEvents < (pending ? 1 : MAX_CONTROL_PAGE_ITEMS)) throw new HistoryBudgetExceeded();
      const query = pending
        ? { cursor: pending.cursor, ...(original.checkpoint ? { checkpoint: { ...original.checkpoint } } : {}) }
        : copyQuery(original);
      const received = await this.request(query, budget, signal, pending);
      if (signal.aborted) throw new Error("History read cancelled");
      const page = parsePage(received, original);
      if (pending && metadataFields.some(field => pending.metadata[field] !== page[field])) throw invalidPage();
      if (page.fragments.length === 0) {
        if (pending) throw invalidPage();
        budget.consumeEvents(page.events.length);
        return page;
      }

      const fragment = page.fragments[0];
      const state = pending ?? this.startFragment(key, page, original);
      if (fragment.event_id !== state.eventId || fragment.index !== state.nextIndex
        || (page.fragment_cursor !== undefined && state.cursors.has(page.fragment_cursor))) throw invalidPage();
      const result = state.assembler.accept({
        protocol_version: PROTOCOL_VERSION,
        type: "timeline_event_fragment",
        session_id: page.session_id,
        leaf_id: page.leaf_id,
        ...fragment,
      });
      if (result.status === "complete") {
        const complete = { ...page, events: [result.event], fragments: [] };
        delete complete.fragment_cursor;
        const parsed = parsePage(complete, original);
        budget.completeFragment(state);
        this.clearPending();
        budget.consumeEvents(1);
        return parsed;
      }
      if (result.status !== "pending" || fragment.final || !page.fragment_cursor) throw invalidPage();
      state.nextIndex += 1;
      state.cursor = page.fragment_cursor;
      state.cursors.add(page.fragment_cursor);
      budget.retainFragment(state);
    }
  }

  private startFragment(key: string, page: SessionHistoryPage, original: HistoryQuery): PendingFragment {
    const metadata: PageMetadata = {
      slot_id: page.slot_id, session_id: page.session_id, snapshot_id: page.snapshot_id,
      leaf_id: page.leaf_id, head_seq: page.head_seq, start_seq: page.start_seq, end_seq: page.end_seq,
      earlier_cursor: page.earlier_cursor, later_cursor: page.later_cursor, checkpoint_match: page.checkpoint_match,
    };
    const state: PendingFragment = {
      key,
      metadata,
      eventId: page.fragments[0].event_id,
      nextIndex: 0,
      cursors: new Set(original.cursor ? [original.cursor] : []),
      assembler: new TimelineEventFragmentAssembler({ session_id: page.session_id, leaf_id: page.leaf_id }),
    };
    this.pending = state;
    return state;
  }

  private request(
    query: HistoryQuery,
    budget: HistoryReadBudget,
    selection: AbortSignal,
    fragment?: PendingFragment,
  ): Promise<SessionHistoryPage> {
    return budget.run(deadline => {
      const signal = AbortSignal.any([deadline, selection]);
      return new Promise<SessionHistoryPage>((resolve, reject) => {
        const abort = () => {
          signal.removeEventListener("abort", abort);
          reject(new Error("History read cancelled"));
        };
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        try {
          budget.beginRequest(fragment);
          Promise.resolve(this.read(query, signal)).then(resolve, reject).finally(() => {
            signal.removeEventListener("abort", abort);
          });
        } catch (error) {
          signal.removeEventListener("abort", abort);
          reject(error);
        }
      });
    });
  }

  private clearPending(): void {
    this.pending?.assembler.reset();
    this.pending = undefined;
  }
}
