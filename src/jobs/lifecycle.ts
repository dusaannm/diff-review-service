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
export async function runJob(job: JobRecord, provider: Provider): Promise<void> {
  const controller = new AbortController();

  appendStatusEvent(job, 'running');
  setStatus(job, 'running');

  try {
    const collected: Finding[] = [];

    for (const chunk of job.chunks) {
      // Yield before each chunk, so a single-chunk job yields at least once.
      // Mock analysis is synchronous CPU work; without this the whole job
      // would run inside one tick and the worker pool would gate nothing.
      await yieldToEventLoop();
      collected.push(...(await provider.analyze(chunk, controller.signal)));
    }

    // `usage` describes the full scan and is unaffected by truncation;
    // `total` is the number of finding events actually emitted.
    const emitted = truncate(canonicalize(collected), job.maxFindings);

    for (const finding of emitted) appendFindingEvent(job, finding);
    appendDoneEvent(job, emitted.length, job.usage);

    job.findings = emitted;
    setStatus(job, 'done');
  } catch (error) {
    const jobError = toJobError(error);
    appendFailedEvent(job, jobError);
    job.error = jobError;
    setStatus(job, 'failed');
  }
}
