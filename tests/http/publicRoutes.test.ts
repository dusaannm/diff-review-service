import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { FakeClock } from '../../src/util/clock.ts';
import { VERSION } from '../../src/version.ts';

describe('GET /health', () => {
  it('is public and reports status, version and uptime', async () => {
    const clock = new FakeClock(1_000);
    const app = buildApp({ config: testConfig(), clock });
    clock.advance(2_500);

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    // Floored: a whole number of seconds, never fractional.
    expect(res.json()).toEqual({ status: 'ok', version: VERSION, uptimeSeconds: 2 });
    expect(Number.isInteger(res.json().uptimeSeconds)).toBe(true);
  });

  it('reports the version declared in package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });
});

describe('GET /spec', () => {
  it('is public and matches the contract exactly', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({ method: 'GET', url: '/spec' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      specVersion: '1.0',
      providers: ['mock', 'llm'],
      limits: {
        maxPayloadBytes: 1048576,
        chunkBytes: 65536,
        maxConcurrentJobs: 4,
        rateLimitPerMinute: 30,
      },
    });
  });

  it('derives its values from the running config rather than literals', async () => {
    const base = testConfig();
    const config = { ...base, limits: { ...base.limits, chunkBytes: 4096, rateLimitPerMinute: 7 } };
    const app = buildApp({ config });

    const res = await app.inject({ method: 'GET', url: '/spec' });

    expect(res.json().limits).toMatchObject({ chunkBytes: 4096, rateLimitPerMinute: 7 });
  });
});

describe('unknown routes', () => {
  it('use the error envelope', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({ method: 'GET', url: '/nope' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
  });
});
