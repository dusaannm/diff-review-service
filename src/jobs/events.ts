import type { Finding } from '../findings/types.ts';
import type { JobError, JobRecord, JobStatus, SseEvent, Subscriber, Usage } from './types.ts';

/**
 * The ONLY writer to `job.events`.
 *
 * Appends with the next sequence number, then notifies subscribers
 * synchronously. Being synchronous is what makes a reader's
 * "drain, then subscribe" sequence atomic: no event can be appended between
 * those two steps, because there is no await for the append to interleave with.
 */
function append(job: JobRecord, event: Omit<SseEvent, 'seq'>): void {
  const entry = { ...event, seq: job.events.length } as SseEvent;
  job.events.push(entry);

  for (const subscriber of job.subscribers) {
    subscriber(entry);
  }
}

export function appendStatusEvent(job: JobRecord, status: 'queued' | 'running' | 'done'): void {
  append(job, { event: 'status', data: { status } });
}

export function appendFailedEvent(job: JobRecord, error: JobError): void {
  append(job, { event: 'status', data: { status: 'failed', error } });
}

export function appendFindingEvent(job: JobRecord, finding: Finding): void {
  append(job, { event: 'finding', data: finding });
}

export function appendDoneEvent(job: JobRecord, total: number, usage: Usage): void {
  append(job, { event: 'done', data: { total, usage } });
}

/**
 * Moves a job to a new status, having ALREADY appended every event that
 * belongs to the old one.
 *
 * Order matters and is the reason this is a named function rather than a bare
 * assignment. A reader decides whether to keep its connection open by asking
 * whether the job is terminal; if the status flipped before the last events
 * were appended, a reader could drain the log, see a terminal job, close, and
 * never receive `done`. Live and replayed streams would then differ — which is
 * precisely what the replay guarantee forbids.
 */
export function setStatus(job: JobRecord, status: JobStatus): void {
  job.status = status;
}

export function subscribe(job: JobRecord, subscriber: Subscriber): () => void {
  job.subscribers.add(subscriber);
  return () => job.subscribers.delete(subscriber);
}
