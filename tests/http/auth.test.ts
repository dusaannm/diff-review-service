import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';

const AUTHORIZED = { authorization: 'Bearer test-token' };

/**
 * The `{ diff: 'x' }` payloads below are deliberately NOT valid unified diffs.
 * That is load-bearing: it proves authentication rejects the request before any
 * body validation runs. Replacing them with a valid diff would silently turn
 * these into ordinary happy-path tests that prove nothing about ordering.
 */
const PROTECTED_ROUTES = [
  { method: 'POST' as const, url: '/v1/reviews' },
  { method: 'GET' as const, url: '/v1/reviews/abc' },
  { method: 'GET' as const, url: '/v1/reviews/abc/stream' },
];

describe('authentication on /v1/*', () => {
  for (const route of PROTECTED_ROUTES) {
    it(`rejects a missing token on ${route.method} ${route.url}`, async () => {
      const app = buildApp({ config: testConfig() });

      const res = await app.inject({ ...route, payload: { diff: 'x' } });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({
        error: { code: 'unauthorized', message: expect.any(String) },
      });
    });

    it(`rejects a wrong token on ${route.method} ${route.url}`, async () => {
      const app = buildApp({ config: testConfig() });

      const res = await app.inject({
        ...route,
        headers: { authorization: 'Bearer wrong-token' },
        payload: { diff: 'x' },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('unauthorized');
    });
  }

  it('answers the SSE route with plain JSON, never an event-stream', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({ method: 'GET', url: '/v1/reviews/abc/stream' });

    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['content-type']).not.toMatch(/event-stream/);
  });

  it('rejects a malformed authorization header', async () => {
    const app = buildApp({ config: testConfig() });

    for (const authorization of ['test-token', 'Basic test-token', 'Bearer', 'Bearer ']) {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/reviews/abc',
        headers: { authorization },
      });
      expect(res.statusCode, authorization).toBe(401);
    }
  });

  it('accepts a case-insensitive Bearer scheme', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/reviews/abc',
      headers: { authorization: 'bearer test-token' },
    });

    expect(res.statusCode).toBe(404); // authenticated; the job simply does not exist
  });

  it('leaves /health and /spec public', async () => {
    const app = buildApp({ config: testConfig() });

    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/spec' })).statusCode).toBe(200);
  });

  it('authenticates before answering an unknown /v1 route', async () => {
    const app = buildApp({ config: testConfig() });

    const unauthenticated = await app.inject({ method: 'GET', url: '/v1/whatever' });
    expect(unauthenticated.statusCode).toBe(401);

    const authenticated = await app.inject({
      method: 'GET',
      url: '/v1/whatever',
      headers: AUTHORIZED,
    });
    expect(authenticated.statusCode).toBe(404);
  });
});
