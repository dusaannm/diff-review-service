import type { ParsedFile } from '../diff/types.ts';
import type { Finding } from '../findings/types.ts';
import type { ErrorCode } from '../http/errors.ts';
import type { ProviderName } from '../config.ts';

export type JobStatus = 'queued' | 'running' | 'done' | 'failed';

export interface Usage {
  inputBytes: number;
  chunks: number;
  cacheHit: boolean;
}

export interface JobError {
  code: ErrorCode;
  message: string;
}

export type StatusEventData =
  | { status: 'queued' | 'running' | 'done' }
  | { status: 'failed'; error: JobError };

/**
 * One entry of a job's append-only log.
 *
 * `seq` is the entry's index. It exists so a subscriber attached after a drain
 * can tell which events it has already seen, without depending on the timing of
 * the subscription.
 */
export type SseEvent =
  | { seq: number; event: 'status'; data: StatusEventData }
  | { seq: number; event: 'finding'; data: Finding }
  | { seq: number; event: 'done'; data: { total: number; usage: Usage } };

export type Subscriber = (event: SseEvent) => void;

export interface JobRecord {
  id: string;
  status: JobStatus;
  createdAt: number;

  provider: ProviderName;
  maxFindings: number;
  /** sha256(diff) + provider + maxFindings. Independent of any idempotency key. */
  cacheKey: string;

  /** Complete and correct from creation — see decision A1/A2. */
  usage: Usage;

  /**
   * Work units. Findings must be identical however these are grouped;
   * the grouping only controls when the loop yields. M6 computes them by
   * byte size on file boundaries.
   */
  chunks: ParsedFile[][];

  /** Sorted, deduplicated and truncated. Set only on `done`. */
  findings?: Finding[];
  /** Set only on `failed`. */
  error?: JobError;

  /** APPEND-ONLY. Never mutated, reordered or truncated. */
  events: SseEvent[];
  subscribers: Set<Subscriber>;
}

export function isTerminal(job: JobRecord): boolean {
  return job.status === 'done' || job.status === 'failed';
}
