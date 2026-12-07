/**
 * Checkpoint interfaces and an in-memory store.
 *
 * A checkpoint is an opaque JSON snapshot of run state; the runtime
 * records one after each completed node. Persistence backends
 * (file, sqlite, ...) implement CheckpointStore.
 */

export interface Checkpoint {
  readonly runId: string;
  readonly nodeId: string;
  readonly seq: number;
  readonly state: unknown;
  readonly createdAt: string;
}

export interface CheckpointStore {
  save(checkpoint: Checkpoint): Promise<void> | void;
  latest(runId: string): Promise<Checkpoint | undefined> | Checkpoint | undefined;
  list(runId: string): Promise<Checkpoint[]> | Checkpoint[];
  /** Build a checkpoint with a monotonic sequence and record it. Optional. */
  record?(runId: string, nodeId: string, state: unknown): Checkpoint;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly byRun = new Map<string, Checkpoint[]>();
  private seq = 0;

  save(checkpoint: Checkpoint): void {
    const list = this.byRun.get(checkpoint.runId) ?? [];
    list.push(checkpoint);
    this.byRun.set(checkpoint.runId, list);
  }

  latest(runId: string): Checkpoint | undefined {
    const list = this.byRun.get(runId);
    return list?.[list.length - 1];
  }

  list(runId: string): Checkpoint[] {
    return [...(this.byRun.get(runId) ?? [])];
  }

  /** Build a checkpoint with monotonic sequence and timestamp. */
  record(runId: string, nodeId: string, state: unknown): Checkpoint {
    this.seq += 1;
    const cp: Checkpoint = {
      runId,
      nodeId,
      seq: this.seq,
      state,
      createdAt: new Date().toISOString(),
    };
    this.save(cp);
    return cp;
  }
}
