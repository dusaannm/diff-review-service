import { describe, expect, it } from 'vitest';
import { WorkerPool } from '../../../src/jobs/pool.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('WorkerPool', () => {
  it('runs up to the concurrency limit and queues the rest', async () => {
    const pool = new WorkerPool(4);
    const gates = Array.from({ length: 5 }, deferred);
    const started: number[] = [];

    gates.forEach((gate, index) => {
      pool.submit(async () => {
        started.push(index);
        await gate.promise;
      });
    });

    // The four running tasks have started; the fifth is waiting, not failing.
    expect(started).toEqual([0, 1, 2, 3]);
    expect(pool.active).toBe(4);
    expect(pool.queued).toBe(1);

    // One macrotask turn is enough for the finished task's continuation chain
    // to run and for the pool to admit the queued one.
    gates[0]?.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(pool.queued).toBe(0);

    for (const gate of gates) gate.resolve();
    await pool.onIdle();

    expect(pool.active).toBe(0);
    expect(pool.queued).toBe(0);
  });

  it('completes every task in a burst larger than the pool', async () => {
    const pool = new WorkerPool(4);
    const completed: number[] = [];

    for (let i = 0; i < 20; i += 1) {
      pool.submit(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        completed.push(i);
      });
    }

    await pool.onIdle();
    expect(completed).toHaveLength(20);
    expect(new Set(completed).size).toBe(20);
  });

  it('starts queued tasks in FIFO order', async () => {
    const pool = new WorkerPool(1);
    const order: string[] = [];

    for (const name of ['a', 'b', 'c']) {
      pool.submit(async () => {
        order.push(name);
        await new Promise((resolve) => setImmediate(resolve));
      });
    }

    await pool.onIdle();
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('survives a task that rejects and keeps draining the queue', async () => {
    const pool = new WorkerPool(2);
    const finished: string[] = [];

    pool.submit(() => Promise.reject(new Error('boom')));
    pool.submit(async () => {
      finished.push('after');
    });

    await pool.onIdle();
    expect(finished).toEqual(['after']);
  });

  it('rejects a nonsensical concurrency', () => {
    expect(() => new WorkerPool(0)).toThrow();
    expect(() => new WorkerPool(-1)).toThrow();
    expect(() => new WorkerPool(1.5)).toThrow();
  });

  it('resolves onIdle immediately when nothing is pending', async () => {
    await expect(new WorkerPool(4).onIdle()).resolves.toBeUndefined();
  });
});
