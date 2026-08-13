import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { FakeClock } from '../../src/util/clock.ts';
import { TokenBucket } from '../../src/http/rateLimit.ts';
import { MINIMAL_DIFF } from '../helpers/diffs.ts';

const JSON_HEADERS = { authorization: 'Bearer test-token', 'content-type': 'application/json' };

function post(app: ReturnType<typeof buildApp>) {
  return app.inject({
    method: 'POST',
    url: '/v1/reviews',
    headers: JSON_HEADERS,
    payload: { diff: MINIMAL_DIFF },
  });
}

describe('token bucket', () => {
  it('absorbs a full burst and then refills continuously', () => {
    const clock = new FakeClock(0);
    const bucket = new TokenBucket(30, 0.5, clock);

    for (let i = 0; i < 30; i += 1) expect(bucket.take().allowed, `take ${i}`).toBe(true);

    const denied = bucket.take();
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(2);

    clock.advance(1_000); // half a token
    expect(bucket.take().allowed).toBe(false);

    clock.advance(1_000); // a full token
    expect(bucket.take().allowed).toBe(true);
  });

  it('rounds Retry-After up to whole seconds from a partially refilled bucket', () => {
    // Refill is 0.5 tokens/s, so a partial bucket needs (1 - tokens) / 0.5
    // seconds for the next whole token, rounded up.
    const cases: { afterMs: number; tokens: number; expected: number }[] = [
      { afterMs: 0, tokens: 0, expected: 2 }, // 1 / 0.5 = 2
      { afterMs: 500, tokens: 0.25, expected: 2 }, // 0.75 / 0.5 = 1.5 -> 2
      { afterMs: 1_000, tokens: 0.5, expected: 1 }, // 0.5 / 0.5 = 1
      { afterMs: 1_500, tokens: 0.75, expected: 1 }, // 0.25 / 0.5 = 0.5 -> 1
      { afterMs: 1_900, tokens: 0.95, expected: 1 }, // 0.05 / 0.5 = 0.1 -> 1
    ];

    for (const { afterMs, tokens, expected } of cases) {
      const clock = new FakeClock(0);
      const bucket = new TokenBucket(30, 0.5, clock);
      for (let i = 0; i < 30; i += 1) bucket.take();

      clock.advance(afterMs);
      const decision = bucket.take();

      expect(decision.allowed, `${tokens} tokens`).toBe(false);
      expect(decision.retryAfterSeconds, `${tokens} tokens`).toBe(expected);
    }
  });

  it('never advertises a Retry-After below one second', () => {
    const clock = new FakeClock(0);
    const bucket = new TokenBucket(30, 0.5, clock);
    for (let i = 0; i < 30; i += 1) bucket.take();

    // 1999ms leaves the bucket a hair short of a full token.
    clock.advance(1_999);
    const decision = bucket.take();

    expect(decision.allowed).toBe(false);
    expect(decision.retryAfterSeconds).toBe(1);
    expect(Number.isInteger(decision.retryAfterSeconds)).toBe(true);
  });

  it('never exceeds capacity while idle', () => {
    const clock = new FakeClock(0);
    const bucket = new TokenBucket(30, 0.5, clock);

    clock.advance(10 * 60 * 1000);
    for (let i = 0; i < 30; i += 1) expect(bucket.take().allowed).toBe(true);
    expect(bucket.take().allowed).toBe(false);
  });
});

describe('rate limiting POST /v1/reviews', () => {
  it('lets a sustained 30 submissions per minute through', async () => {
    const clock = new FakeClock(0);
    const app = buildApp({ config: testConfig(), clock });

    // 30 requests spread evenly across each of three minutes, matching the
    // 0.5 tokens/s refill exactly.
    for (let minute = 0; minute < 3; minute += 1) {
      for (let i = 0; i < 30; i += 1) {
        const res = await post(app);
        expect(res.statusCode, `minute ${minute} request ${i}`).toBe(202);
        clock.advance(2_000);
      }
    }
  });

  it('answers 429 with Retry-After beyond the burst', async () => {
    const clock = new FakeClock(0);
    const app = buildApp({ config: testConfig(), clock });

    for (let i = 0; i < 30; i += 1) expect((await post(app)).statusCode).toBe(202);

    const res = await post(app);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 'rate_limited', message: expect.any(String) } });
    expect(res.headers['retry-after']).toBe('2');

    clock.advance(2_000);
    expect((await post(app)).statusCode).toBe(202);
  });

  it('never rate limits GETs', async () => {
    const clock = new FakeClock(0);
    const app = buildApp({ config: testConfig(), clock });

    for (let i = 0; i < 100; i += 1) {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/reviews/abc',
        headers: { authorization: 'Bearer test-token' },
      });
      expect(res.statusCode, `get ${i}`).toBe(404);
    }
  });

  it('scopes buckets per token', async () => {
    const clock = new FakeClock(0);
    const base = testConfig();
    const app = buildApp({ config: { ...base, authTokens: ['token-a', 'token-b'] }, clock });

    const submit = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/reviews',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        payload: { diff: MINIMAL_DIFF },
      });

    for (let i = 0; i < 30; i += 1) expect((await submit('token-a')).statusCode).toBe(202);
    expect((await submit('token-a')).statusCode).toBe(429);
    expect((await submit('token-b')).statusCode).toBe(202);
  });
});
