import { randomUUID } from 'node:crypto';
import type { ProviderName } from '../config.ts';
import type { ParsedFile } from '../diff/types.ts';
import { appendStatusEvent } from './events.ts';
import type { JobRecord, Usage } from './types.ts';

export interface NewJob {
  provider: ProviderName;
  maxFindings: number;
  cacheKey: string;
  usage: Usage;
  chunks: ParsedFile[][];
}

export interface JobStore {
  create(input: NewJob): JobRecord;
  get(id: string): JobRecord | undefined;
  size(): number;
}

/**
 * In-memory store. Jobs are retained for the process lifetime (decision H10):
 * no TTL and no eviction, so a jobId never flips from 200 back to 404.
 */
export class InMemoryJobStore implements JobStore {
  readonly #jobs = new Map<string, JobRecord>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  create(input: NewJob): JobRecord {
    const job: JobRecord = {
      id: randomUUID(),
      status: 'queued',
      createdAt: this.#now(),
      provider: input.provider,
      maxFindings: input.maxFindings,
      cacheKey: input.cacheKey,
      usage: input.usage,
      chunks: input.chunks,
      events: [],
      subscribers: new Set(),
    };

    // The log records every state the job enters, `queued` included, so a
    // computed job and a cache-hit job produce identical event sequences.
    appendStatusEvent(job, 'queued');

    this.#jobs.set(job.id, job);
    return job;
  }

  get(id: string): JobRecord | undefined {
    return this.#jobs.get(id);
  }

  size(): number {
    return this.#jobs.size;
  }
}
