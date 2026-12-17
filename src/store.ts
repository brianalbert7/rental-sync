/** Where a host keeps external blocks. Implement `BlockStore` over your own database. */

import { type Attempt, type HistoryStore, nextState, type SourceState } from "./history.js";
import { applyPlan, type ExternalBlock, type SyncPlan } from "./plan.js";

export interface StoredBlocks {
  readonly blocks: readonly ExternalBlock[];
  /** Changes with every `commit`, also one without changes. Opaque to Rental Sync. */
  readonly revision: string;
}

export interface BlockStore {
  /** The source's blocks, or an empty list for a source never seen. Throw if they cannot be read. */
  load(sourceId: string): Promise<StoredBlocks>;
  /**
   * Apply every change of the plan, or none, and only if the source is still at
   * `revision`. Return false, having changed nothing, if it is not. Called with
   * no changes too, to find out whether another sync came first. Must never
   * touch another source's blocks or the host's own reservations.
   */
  commit(plan: SyncPlan, revision: string): Promise<boolean>;
}

/** Keeps blocks in memory. For tests and demonstrations: everything is lost on exit. */
export class MemoryBlockStore implements BlockStore {
  readonly #sources = new Map<string, { blocks: readonly ExternalBlock[]; revision: number }>();

  async load(sourceId: string): Promise<StoredBlocks> {
    const { blocks, revision } = this.#read(sourceId);
    return { blocks, revision: String(revision) };
  }

  async commit(plan: SyncPlan, revision: string): Promise<boolean> {
    const current = this.#read(plan.sourceId);
    if (String(current.revision) !== revision) return false;
    this.#sources.set(plan.sourceId, {
      blocks: applyPlan(current.blocks, plan),
      revision: current.revision + 1,
    });
    return true;
  }

  #read(sourceId: string) {
    return this.#sources.get(sourceId) ?? { blocks: [], revision: 0 };
  }
}

/** Keeps history in memory. For tests and demonstrations. */
export class MemoryHistoryStore implements HistoryStore {
  readonly #states = new Map<string, SourceState>();
  readonly #attempts: Attempt[] = [];

  async state(sourceId: string): Promise<SourceState | null> {
    return this.#states.get(sourceId) ?? null;
  }

  async record(attempt: Attempt): Promise<void> {
    const before = this.#states.get(attempt.sourceId) ?? null;
    this.#states.set(attempt.sourceId, nextState(before, attempt));
    this.#attempts.push(attempt);
  }

  async recent(sourceId: string, limit: number): Promise<readonly Attempt[]> {
    return this.#attempts
      .filter((attempt) => attempt.sourceId === sourceId)
      .reverse()
      .slice(0, limit);
  }
}
