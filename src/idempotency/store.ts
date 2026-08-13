import { sha256 } from '../util/hash.ts';

export interface IdempotencyRecord {
  bodyHash: string;
  jobId: string;
}

/**
 * `Idempotency-Key: <key>` handling. Distinct from the result cache and
 * deliberately independent of it:
 *
 *  - same key + byte-identical body  -> the SAME jobId, no new work
 *  - same key + a different body     -> 409 idempotency_conflict
 *
 * Keyed globally rather than per-token (decision E3), following the store shape
 * the contract gives. Harmless while auth is a single shared token.
 */
export class IdempotencyStore {
  readonly #records = new Map<string, IdempotencyRecord>();

  get(key: string): IdempotencyRecord | undefined {
    return this.#records.get(key);
  }

  remember(key: string, bodyHash: string, jobId: string): void {
    this.#records.set(key, { bodyHash, jobId });
  }

  size(): number {
    return this.#records.size;
  }
}

/** Hash of the exact bytes received, never of a re-serialized object. */
export function hashBody(rawBody: Buffer | undefined): string {
  return sha256(rawBody ?? Buffer.alloc(0));
}
