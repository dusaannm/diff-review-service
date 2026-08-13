import type { ProviderName } from '../config.ts';
import type { Finding } from '../findings/types.ts';
import { sha256 } from '../util/hash.ts';

/**
 * Cache key: sha256(diff) + provider + maxFindings, and nothing else.
 *
 * The idempotency key is deliberately NOT part of it. The two mechanisms are
 * independent: idempotency is about a client retrying one request, caching is
 * about the same work having already been done for anyone. Mixing them would
 * mean a repeat submission missed the cache merely because it carried a
 * different retry key.
 */
export function cacheKey(diff: string, provider: ProviderName, maxFindings: number): string {
  return `${sha256(diff)}:${provider}:${maxFindings}`;
}

/**
 * Results of completed jobs. A hit produces a NEW job whose findings are copied
 * rather than recomputed.
 *
 * Only successful jobs are stored — a failed job is never cached, so a
 * transient provider failure cannot be served to later callers as a result.
 * The FULL canonical finding list is stored; truncation is applied per job on
 * read, so the stored value never depends on how it was first requested.
 */
export class ResultCache {
  readonly #entries = new Map<string, readonly Finding[]>();

  get(key: string): readonly Finding[] | undefined {
    return this.#entries.get(key);
  }

  set(key: string, findings: readonly Finding[]): void {
    this.#entries.set(key, findings);
  }

  size(): number {
    return this.#entries.size;
  }
}
