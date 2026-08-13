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
