import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { FakeClock } from '../../src/util/clock.ts';
import { WorkerPool } from '../../src/jobs/pool.ts';
import { MINIMAL_DIFF } from '../helpers/diffs.ts';
import { fetchRaw, listen } from '../helpers/httpClient.ts';

const TOKEN = 'test-token';

const running: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => app.close()));
});

async function harness(clock?: FakeClock) {
  const config = testConfig();
  const pool = new WorkerPool(config.limits.maxConcurrentJobs);
  const app = buildApp({ config, pool, ...(clock === undefined ? {} : { clock }) });
  running.push(app);
  return { app, pool, base: await listen(app) };
}

function submit(base: string) {
  return fetchRaw(`${base}/v1/reviews`, {
    token: TOKEN,
    method: 'POST',
    body: JSON.stringify({ diff: MINIMAL_DIFF }),
  });
}

describe('Retry-After over the wire', () => {
  it('reports whole seconds from a partially refilled bucket', async () => {
    const clock = new FakeClock(0);
    const { base } = await harness(clock);

    for (let i = 0; i < 30; i += 1) expect((await submit(base)).status).toBe(202);

    // Empty bucket: a full token is two seconds away.
    const empty = await submit(base);
    expect(empty.status).toBe(429);
    expect(empty.headers['retry-after']).toBe('2');

    // Half a token accrued: one second remains, not two.
    clock.advance(1_000);
    const half = await submit(base);
    expect(half.status).toBe(429);
    expect(half.headers['retry-after']).toBe('1');

    // Three quarters: still one whole second once rounded up.
    clock.advance(500);
    const threeQuarters = await submit(base);
    expect(threeQuarters.status).toBe(429);
    expect(threeQuarters.headers['retry-after']).toBe('1');

    // A full token is available again.
    clock.advance(500);
    expect((await submit(base)).status).toBe(202);
  });

  it('sends Retry-After as an integer with no units or decimals', async () => {
    const clock = new FakeClock(0);
    const { base } = await harness(clock);

    for (let i = 0; i < 30; i += 1) await submit(base);
    const limited = await submit(base);

    const header = limited.headers['retry-after'];
    expect(typeof header).toBe('string');
    expect(header).toMatch(/^\d+$/);
    expect(Number(header)).toBeGreaterThanOrEqual(1);
  });
});

describe('never 5xx under burst', () => {
  it('answers ~200 concurrent submissions with only 202 or 429', async () => {
    const { base, pool } = await harness();

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);

    try {
      const responses = await Promise.all(
        Array.from({ length: 200 }, () => submit(base)),
      );

      const statuses = new Set(responses.map((res) => res.status));
      expect([...statuses].sort(), `saw ${[...statuses].join(', ')}`).toEqual([202, 429]);
      expect(responses.some((res) => res.status === 202)).toBe(true);
      expect(responses.some((res) => res.status === 429)).toBe(true);

      // Every response carries a well-formed body of the right shape.
      for (const res of responses) {
        const body = JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
        if (res.status === 202) {
          expect(body).toEqual({ jobId: expect.any(String), status: 'queued' });
        } else {
          expect(body).toEqual({
            error: { code: 'rate_limited', message: expect.any(String) },
          });
          expect(res.headers['retry-after']).toMatch(/^\d+$/);
        }
      }

      // The accepted work drains without error.
      await pool.onIdle();

      // Give any straggling rejection a turn to surface.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('stays healthy after the burst', async () => {
    const { base, pool } = await harness();

    await Promise.all(Array.from({ length: 200 }, () => submit(base)));
    await pool.onIdle();

    const health = await fetchRaw(`${base}/health`);
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body.toString('utf8'))).toMatchObject({ status: 'ok' });

    const spec = await fetchRaw(`${base}/spec`);
    expect(spec.status).toBe(200);
  });

  it('keeps serving GETs during a burst that is rate limiting POSTs', async () => {
    const { base, pool } = await harness();

    const created = await submit(base);
    expect(created.status).toBe(202);
    const { jobId } = JSON.parse(created.body.toString('utf8')) as { jobId: string };

    const [posts, gets] = await Promise.all([
      Promise.all(Array.from({ length: 100 }, () => submit(base))),
      Promise.all(
        Array.from({ length: 50 }, () =>
          fetchRaw(`${base}/v1/reviews/${jobId}`, { token: TOKEN }),
        ),
      ),
    ]);

    expect(posts.some((res) => res.status === 429)).toBe(true);
    // GETs are never rate limited, whatever the POSTs are doing.
    expect(new Set(gets.map((res) => res.status))).toEqual(new Set([200]));

    await pool.onIdle();
  });
});
