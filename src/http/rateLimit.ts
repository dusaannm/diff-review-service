import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.ts';
import type { Clock } from '../util/clock.ts';
import { ApiError } from './errors.ts';
import { callerIdentity, pathOf } from './auth.ts';

export interface RateLimitDecision {
  allowed: boolean;
  /** Whole seconds until the next token, rounded up. Only set when denied. */
  retryAfterSeconds: number;
}

/**
 * Continuous-refill token bucket.
 *
 * capacity = rateLimitPerMinute, refill = rateLimitPerMinute / 60 per second.
 * With the contract's numbers that is capacity 30 and 0.5 tokens/s, so a burst
 * of 30 is absorbed and a sustained 30/min never trips.
 */
export class TokenBucket {
  readonly #capacity: number;
  readonly #refillPerSecond: number;
  readonly #clock: Clock;
  #tokens: number;
  #lastRefillMs: number;

  constructor(capacity: number, refillPerSecond: number, clock: Clock) {
    this.#capacity = capacity;
    this.#refillPerSecond = refillPerSecond;
    this.#clock = clock;
    this.#tokens = capacity;
    this.#lastRefillMs = clock.now();
  }

  #refill(): void {
    const now = this.#clock.now();
    const elapsedSeconds = Math.max(0, now - this.#lastRefillMs) / 1000;
    this.#tokens = Math.min(this.#capacity, this.#tokens + elapsedSeconds * this.#refillPerSecond);
    this.#lastRefillMs = now;
  }

  take(): RateLimitDecision {
    this.#refill();

    if (this.#tokens >= 1) {
      this.#tokens -= 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }

    // Reached only when tokens < 1, and tokens never goes below 0, so the
    // deficit is in (0, 1] and the ceiling of a positive number is already at
    // least 1. No floor is needed, and adding one would be code no test could
    // ever exercise.
    const deficit = 1 - this.#tokens;
    return { allowed: false, retryAfterSeconds: Math.ceil(deficit / this.#refillPerSecond) };
  }
}

/**
 * One bucket per bearer token. With a single shared token this is equivalent to
 * a global bucket; per-IP was rejected because Fly's proxy makes client IPs
 * unreliable and one client's burst would then deny another's.
 */
export class RateLimiter {
  readonly #buckets = new Map<string, TokenBucket>();
  readonly #capacity: number;
  readonly #refillPerSecond: number;
  readonly #clock: Clock;

  constructor(config: Config, clock: Clock) {
    this.#capacity = config.limits.rateLimitPerMinute;
    this.#refillPerSecond = config.limits.rateLimitPerMinute / 60;
    this.#clock = clock;
  }

  take(identity: string): RateLimitDecision {
    let bucket = this.#buckets.get(identity);
    if (bucket === undefined) {
      bucket = new TokenBucket(this.#capacity, this.#refillPerSecond, this.#clock);
      this.#buckets.set(identity, bucket);
    }
    return bucket.take();
  }
}

/** Rate limiting applies to POST /v1/reviews only. GETs are never limited. */
export function isRateLimited(req: FastifyRequest): boolean {
  return req.method === 'POST' && pathOf(req.url) === '/v1/reviews';
}

/**
 * onRequest hook, registered immediately AFTER the auth hook.
 *
 * It must be onRequest rather than preHandler: Fastify parses the body at the
 * `parsing` stage, which sits between onRequest and preHandler. A preHandler
 * limiter would let an oversized or malformed body answer 413/400 before the
 * limiter ever ran, inverting the contract's check order. A token is consumed
 * as soon as auth passes, so a flood of oversized bodies is still limited.
 */
export function makeRateLimitHook(limiter: RateLimiter) {
  return async function rateLimitHook(req: FastifyRequest): Promise<void> {
    if (!isRateLimited(req)) return;

    const decision = limiter.take(callerIdentity(req));
    if (!decision.allowed) {
      throw new ApiError('rate_limited', 'Too many requests.', {
        'retry-after': String(decision.retryAfterSeconds),
      });
    }
  };
}
