import { canonicalize, truncate } from '../findings/order.ts';
import type { Finding } from '../findings/types.ts';
import type { Provider } from '../providers/types.ts';
import {
  appendDoneEvent,
  appendFailedEvent,
  appendFindingEvent,
  appendStatusEvent,
  setStatus,
} from './events.ts';
import type { JobError, JobRecord } from './types.ts';

/** Hands the event loop a turn, so other jobs and open streams make progress. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface Deadline {
  expired: Promise<never>;
  cancel: () => void;
}

/** Aborts the provider and rejects once the budget is spent. */
function startDeadline(timeoutMs: number, controller: AbortController): Deadline {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Reject BEFORE aborting. `controller.abort()` runs the provider's own
      // abort listener synchronously, so aborting first would let the
      // provider's generic "aborted" rejection win the race and the job would
      // report that instead of the timeout that actually caused it.
      reject(new Error(`Analysis exceeded its ${timeoutMs}ms budget.`));
      controller.abort();
    }, timeoutMs);
    timer.unref();
  });

  // Nothing else observes this promise until it is raced, and an unraced
  // rejection would be unhandled.
  expired.catch(() => undefined);

  return { expired, cancel: () => clearTimeout(timer) };
}

function raceDeadline<T>(work: Promise<T>, deadline: Deadline | undefined): Promise<T> {
  return deadline === undefined ? work : Promise.race([work, deadline.expired]);
}

function toJobError(error: unknown): JobError {
  return {
    code: 'internal',
    message: error instanceof Error ? error.message : 'Analysis failed.',
  };
}

/**
 * Runs one job to completion. Never throws: a failure becomes a `failed` job.
 *
 * EVENT ORDERING (the reason this function is shaped the way it is): every
 * event belonging to a state is appended BEFORE the job enters the next state.
 * A reader decides whether to keep its connection open by asking whether the
 * job is terminal, so if the status flipped first, a reader could drain the
 * log, see a terminal job, close, and never receive `done` — making a live
 * stream differ from a replayed one.
 */
export interface JobOptions {
  /**
   * Wall-clock budget for the whole analysis. Derived from the provider's own
   * timeout and retry budget — not an independent number.
   *
   * The guard lives on the JOB, deliberately, not on the stream handler. A hung
   * provider must fail the job, because failing the job terminates the event
   * log, which ends every attached stream and every future one. A timeout on
   * the stream would end one reader's connection while the job stayed running
   * forever, so the next connection would hang exactly the same way.
   */
  timeoutMs?: number;
}

export interface JobHooks extends JobOptions {
  /**
   * Called with the FULL canonical finding list when a job succeeds, before the
   * job is marked done. Failed jobs never fire it, so a transient provider
   * failure can never be cached and served to later callers.
   */
  onSuccess?: (job: JobRecord, allFindings: readonly Finding[]) => void;
}

export async function runJob(
  job: JobRecord,
  provider: Provider,
  hooks: JobHooks = {},
): Promise<void> {
  const controller = new AbortController();

  appendStatusEvent(job, 'running');
  setStatus(job, 'running');

  try {
    const collected: Finding[] = [];
    const deadline = hooks.timeoutMs === undefined ? undefined : startDeadline(hooks.timeoutMs, controller);

    for (const chunk of job.chunks) {
      // Yield before each chunk, so a single-chunk job yields at least once.
      // Mock analysis is synchronous CPU work; without this the whole job
      // would run inside one tick and the worker pool would gate nothing.
      await yieldToEventLoop();
      collected.push(...(await raceDeadline(provider.analyze(chunk, controller.signal), deadline)));
    }

    deadline?.cancel();

    // `usage` describes the full scan and is unaffected by truncation;
    // `total` is the number of finding events actually emitted.
    const all = canonicalize(collected);
    const emitted = truncate(all, job.maxFindings);

    hooks.onSuccess?.(job, all);

    for (const finding of emitted) appendFindingEvent(job, finding);
    appendDoneEvent(job, emitted.length, job.usage);

    job.findings = emitted;
    setStatus(job, 'done');
  } catch (error) {
    controller.abort();
    const jobError = toJobError(error);
    appendFailedEvent(job, jobError);
    job.error = jobError;
    setStatus(job, 'failed');
  }
}

/**
 * Builds a cache-hit job's log without doing the work again.
 *
 * The synthesized sequence is the same one a computed job produces —
 * status(queued) at creation, then status(running), a finding event each, then
 * done — so a stream reader cannot tell the two apart. The ONLY difference
 * anywhere in the log is `usage.cacheHit`, which lives inside the done event's
 * payload; every finding frame is byte-identical to the original job's.
 *
 * Written synchronously at creation, so the job is terminal before the 202 is
 * sent and a client that connects immediately replays a complete log.
 */
export function materializeCachedJob(job: JobRecord, cached: readonly Finding[]): void {
  appendStatusEvent(job, 'running');
  setStatus(job, 'running');

  const emitted = truncate(cached, job.maxFindings);
  for (const finding of emitted) appendFindingEvent(job, finding);
  appendDoneEvent(job, emitted.length, job.usage);

  job.findings = emitted;
  setStatus(job, 'done');
}
