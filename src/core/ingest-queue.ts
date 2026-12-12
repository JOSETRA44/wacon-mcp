import type { Store } from "./store.js";

/**
 * The buffer between Baileys' events and the database.
 *
 * Baileys delivers events synchronously and waits for nothing, so a handler
 * that converted, vectorized and wrote a 5 000-message history batch held the
 * event loop for the whole batch — and with it the socket's credential saves,
 * keep-alives and connection updates. Handlers now only push jobs here and
 * return; this queue writes them later, in order, a bounded batch per
 * transaction, yielding to the event loop between slices of work.
 *
 * Guarantees:
 * - Order: one FIFO for every store-writing event, so a delete never lands
 *   before the message it deletes, nor a receipt before its message.
 * - Isolation: each job is its own transaction. One that fails (database
 *   locked, disk full) is rolled back, logged and counted; the queue moves on.
 * - Bounded memory without loss: when `maxPending` items are waiting, the
 *   next push makes the socket wait — it writes synchronously until the queue
 *   is back down to `resumeAt` — instead of growing without limit or dropping
 *   anything. Each such stall is logged and counted for status/doctor.
 */
export interface IngestJob {
  /** error_log operation ("sync.history", "sync.upsert"…). */
  op: string;
  /** Items the job carries (messages, chats…): what the limits count. */
  size: number;
  /** For error_log, when the whole job belongs to one chat. */
  chatJid?: string | null;
  /** The writes. Runs inside a transaction; may return work to do once it commits. */
  write: () => (() => void) | void;
  /** The job's transaction was rolled back. */
  onError?: (err: unknown) => void;
}

export interface IngestLimits {
  /** Most items one job (one transaction) carries. */
  batchSize: number;
  /** Items waiting at which a push makes the socket wait. */
  maxPending: number;
  /** How far down a stalled push drains before the socket carries on. */
  resumeAt: number;
  /** Longest stretch of writing before yielding to the event loop. */
  sliceMs: number;
}

export const DEFAULT_INGEST_LIMITS: IngestLimits = { batchSize: 100, maxPending: 20_000, resumeAt: 10_000, sliceMs: 20 };

export interface IngestStats {
  /** Items received but not yet written. */
  pending: number;
  /** Items written since the daemon started. */
  processed: number;
  /** Items lost to a rolled-back job (each one is in error_log). */
  failed: number;
  /** Times the queue filled up and made the socket wait. */
  stalls: number;
  lastStallAt: number | null;
  /** Last time a job committed. */
  lastWriteAt: number | null;
  maxPending: number;
}

export class IngestQueue {
  readonly limits: IngestLimits;
  private jobs: IngestJob[] = [];
  private head = 0;
  private pending = 0;
  private processed = 0;
  private failed = 0;
  private stalls = 0;
  private lastStallAt: number | null = null;
  private lastWriteAt: number | null = null;
  private scheduled = false;
  private draining = false;
  private waiters: (() => void)[] = [];

  constructor(
    private store: Store,
    private report: (op: string, chatJid: string | null, err: unknown) => void,
    limits: Partial<IngestLimits> = {}
  ) {
    this.limits = { ...DEFAULT_INGEST_LIMITS, ...limits };
  }

  push(job: IngestJob): void {
    if (this.pending >= this.limits.maxPending && !this.draining) {
      this.stalls++;
      this.lastStallAt = Date.now();
      console.error(`[wacon] ingesta: cola llena (${this.pending} pendientes); el socket espera a que se guarden hasta quedar ${this.limits.resumeAt}`);
      this.drainTo(this.limits.resumeAt);
    }
    this.jobs.push(job);
    this.pending += job.size;
    this.schedule();
  }

  /** Resolves once everything pushed so far is written. */
  idle(): Promise<void> {
    if (this.length() === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Write everything now, synchronously (shutdown). */
  flush(): void {
    this.drainTo(0);
  }

  stats(): IngestStats {
    return {
      pending: this.pending,
      processed: this.processed,
      failed: this.failed,
      stalls: this.stalls,
      lastStallAt: this.lastStallAt,
      lastWriteAt: this.lastWriteAt,
      maxPending: this.limits.maxPending,
    };
  }

  private length(): number {
    return this.jobs.length - this.head;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    // setImmediate runs after pending I/O, so the socket gets its turn
    // between slices.
    setImmediate(() => {
      this.scheduled = false;
      if (this.draining) return;
      const deadline = performance.now() + this.limits.sliceMs;
      this.draining = true;
      try {
        while (this.length() > 0 && performance.now() < deadline) this.runOne();
      } finally {
        this.draining = false;
      }
      if (this.length() > 0) this.schedule();
      else this.settle();
    });
  }

  private drainTo(target: number): void {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.length() > 0 && this.pending > target) this.runOne();
    } finally {
      this.draining = false;
    }
    if (this.length() === 0) this.settle();
  }

  private runOne(): void {
    const job = this.jobs[this.head]!;
    this.jobs[this.head++] = undefined as unknown as IngestJob;
    if (this.head > 1024 && this.head * 2 > this.jobs.length) {
      this.jobs = this.jobs.slice(this.head);
      this.head = 0;
    }
    let after: (() => void) | void;
    try {
      after = this.store.atomically(job.write);
      this.processed += job.size;
      this.lastWriteAt = Date.now();
    } catch (err) {
      this.failed += job.size;
      try {
        job.onError?.(err);
      } catch {
        // bookkeeping only; the failure itself is reported below
      }
      this.report(job.op, job.chatJid ?? null, err);
      return;
    } finally {
      this.pending -= job.size;
    }
    try {
      after?.();
    } catch (err) {
      console.error(`[wacon] ingesta: ${job.op} tras guardar: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private settle(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
}
