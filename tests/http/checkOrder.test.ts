import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { FakeClock } from '../../src/util/clock.ts';

const AUTHORIZED = { authorization: 'Bearer test-token' };
const JSON_HEADERS = { ...AUTHORIZED, 'content-type': 'application/json' };
const MAX_PAYLOAD_BYTES = 1_048_576;

/** A body of exactly `bytes` length that is also syntactically broken JSON. */
function oversizedGarbage(bytes: number): string {
  return '{'.repeat(bytes);
}

describe('POST /v1/reviews check order', () => {
  it('413s an oversized body before it is parsed as JSON', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: JSON_HEADERS,
      payload: oversizedGarbage(MAX_PAYLOAD_BYTES + 1),
    });

    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
  });

  it('accepts a body of exactly the limit', async () => {
    const app = buildApp({ config: testConfig() });
    const padding = 'a'.repeat(MAX_PAYLOAD_BYTES - '{"diff":""}'.length);
    const payload = `{"diff":"${padding}"}`;
    expect(Buffer.byteLength(payload, 'utf8')).toBe(MAX_PAYLOAD_BYTES);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: JSON_HEADERS,
      payload,
    });

    expect(res.statusCode).not.toBe(413);
  });

  it('400s malformed JSON', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: JSON_HEADERS,
      payload: '{"diff": ',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_json');
  });

  it('400s a body that is not JSON at all, rather than 415', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: { ...AUTHORIZED, 'content-type': 'text/plain' },
      payload: 'hello',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_json');
  });

  it('400s an empty body', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: JSON_HEADERS,
      payload: '',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_json');
  });

  it('422s a missing or empty diff', async () => {
    const app = buildApp({ config: testConfig() });

    for (const payload of ['{}', '{"diff":""}', '{"diff":123}', '[]']) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/reviews',
        headers: JSON_HEADERS,
        payload,
      });
      expect(res.statusCode, payload).toBe(422);
      expect(res.json().error.code, payload).toBe('invalid_diff');
    }
  });

  // UNSKIP IN M2. The diff parser is what turns "a non-empty string" into "a
  // parseable unified diff"; until it exists, POST accepts any non-empty diff.
  it.skip('422s a non-empty string that is not a unified diff', async () => {
    const app = buildApp({ config: testConfig() });

    const notDiffs = [
      'hello',
      // Has a +++ header but no hunk.
      '--- a/x.ts\n+++ b/x.ts\n',
      // Has a hunk but no +++ header.
      '@@ -1,2 +1,2 @@\n context\n+added\n',
      '{"looks":"like json"}',
    ];

    for (const diff of notDiffs) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/reviews',
        headers: JSON_HEADERS,
        payload: { diff },
      });
      expect(res.statusCode, diff).toBe(422);
      expect(res.json().error.code, diff).toBe('invalid_diff');
    }
  });

  it('401s before it rate limits', async () => {
    const clock = new FakeClock(0);
    const app = buildApp({ config: testConfig(), clock });

    // Far more than the burst capacity, all unauthenticated.
    for (let i = 0; i < 40; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/v1/reviews', payload: { diff: 'x' } });
      expect(res.statusCode).toBe(401);
    }

    // The bucket was never touched, so an authorized caller still gets through.
    const authorized = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: JSON_HEADERS,
      payload: { diff: 'x' },
    });
    expect(authorized.statusCode).toBe(202);
  });

  it('rate limits before it measures the payload', async () => {
    const clock = new FakeClock(0);
    const app = buildApp({ config: testConfig(), clock });

    // Drain the burst with well-formed requests; the clock never advances, so
    // no tokens refill.
    for (let i = 0; i < 30; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/reviews',
        headers: JSON_HEADERS,
        payload: { diff: 'x' },
      });
      expect(res.statusCode, `request ${i}`).toBe(202);
    }

    // This body is both oversized and unparseable. Rate limiting is step 2 of
    // the contract's check order, ahead of payload size and JSON parsing, so
    // the answer must be 429 — not 413 and not 400.
    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: JSON_HEADERS,
      payload: oversizedGarbage(MAX_PAYLOAD_BYTES + 1),
    });

    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('rate_limited');
    expect(res.headers['retry-after']).toBe('2');
  });
});
