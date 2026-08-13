export type Task = () => Promise<void>;

/**
 * Bounded-concurrency worker pool over an unbounded FIFO queue.
 *
 * Node runs one thread, so this is a semaphore rather than a set of workers.
 * That is only meaningful because the job loop yields to the event loop
 * between chunks (decision E1) — without those yields, synchronous analysis
 * would run to completion inside a single tick and the pool would gate
 * nothing.
 *
 * The queue is unbounded: a fifth job waits, it never fails.
 */
export class WorkerPool {
  readonly #concurrency: number;
  readonly #queue: Task[] = [];
  #active = 0;
  #idleWaiters: (() => void)[] = [];

  constructor(concurrency: number) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error(`concurrency must be a positive integer, got ${concurrency}`);
    }
    this.#concurrency = concurrency;
  }

  get active(): number {
    return this.#active;
  }

  get queued(): number {
    return this.#queue.length;
  }

  submit(task: Task): void {
    this.#queue.push(task);
    this.#pump();
  }

  /** Resolves when nothing is running and nothing is waiting. */
  onIdle(): Promise<void> {
    if (this.#active === 0 && this.#queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  #pump(): void {
    while (this.#active < this.#concurrency && this.#queue.length > 0) {
      const task = this.#queue.shift();
      if (task === undefined) break;

      this.#active += 1;
      // A task is responsible for its own failures; the pool must survive one
      // regardless, or a single bad job would wedge the queue forever.
      void task()
        .catch(() => undefined)
        .finally(() => {
          this.#active -= 1;
          this.#pump();
          this.#settleIdle();
        });
    }

    this.#settleIdle();
  }

  #settleIdle(): void {
    if (this.#active > 0 || this.#queue.length > 0) return;
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}
