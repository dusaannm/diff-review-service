import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { InMemoryJobStore } from '../../src/jobs/store.ts';
import { WorkerPool } from '../../src/jobs/pool.ts';
import { MINIMAL_DIFF, CLEAN_DIFF } from '../helpers/diffs.ts';

const JSON_HEADERS = { authorization: 'Bearer test-token', 'content-type': 'application/json' };

const DIRTY_DIFF = [
  '--- a/src/dirty.ts',
  '+++ b/src/dirty.ts',
  '@@ -1,1 +1,3 @@',
  ' export function run() {',
  "+  console.log('one');",
  '+  // TODO: two',
  '',
].join('\n');

function harness() {
  const config = testConfig();
  const store = new InMemoryJobStore(() => 0);
  const pool = new WorkerPool(config.limits.maxConcurrentJobs);
  return { app: buildApp({ config, store, pool }), store, pool };
}

async function submit(app: ReturnType<typeof buildApp>, diff: string, options?: unknown) {
  return app.inject({
    method: 'POST',
    url: '/v1/reviews',
    headers: JSON_HEADERS,
    payload: options === undefined ? { diff } : { diff, options },
  });
}

describe('POST /v1/reviews creates a job', () => {
  it('answers 202 with an opaque jobId and status queued', async () => {
    const { app, store } = harness();

    const res = await submit(app, MINIMAL_DIFF);

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ jobId: expect.any(String), status: 'queued' });
    expect(store.get(res.json().jobId)).toBeDefined();
  });

  it('records usage that is already correct at queued', async () => {
    const { app, store } = harness();

    const jobId = (await submit(app, DIRTY_DIFF)).json().jobId as string;

    expect(store.get(jobId)?.usage).toEqual({
      inputBytes: Buffer.byteLength(DIRTY_DIFF, 'utf8'),
      chunks: 1,
      cacheHit: false,
    });
  });
});

describe('GET /v1/reviews/:jobId', () => {
  it('404s an unknown job', async () => {
    const { app } = harness();

    const res = await app.inject({
      method: 'GET',
      url: '/v1/reviews/nope',
      headers: { authorization: 'Bearer test-token' },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
  });

  it('omits findings until the job is done', async () => {
    const { app, store } = harness();
    const jobId = (await submit(app, DIRTY_DIFF)).json().jobId as string;

    const queued = await app.inject({
      method: 'GET',
      url: `/v1/reviews/${jobId}`,
      headers: { authorization: 'Bearer test-token' },
    });

    expect(queued.json()).not.toHaveProperty('findings');
    expect(queued.json().usage).toBeDefined();
    expect(['queued', 'running']).toContain(queued.json().status);

    void store;
  });

  it('returns sorted findings once done', async () => {
    const { app, pool } = harness();
    const jobId = (await submit(app, DIRTY_DIFF)).json().jobId as string;

    await pool.onIdle();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/reviews/${jobId}`,
      headers: { authorization: 'Bearer test-token' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      jobId,
      status: 'done',
      findings: [
        {
          id: 'MOCK-007:src/dirty.ts:2',
          ruleId: 'MOCK-007',
          path: 'src/dirty.ts',
          line: 2,
          severity: 'low',
          category: 'style',
          title: 'console.log left in',
          evidence: "  console.log('one');",
        },
        {
          id: 'MOCK-008:src/dirty.ts:3',
          ruleId: 'MOCK-008',
          path: 'src/dirty.ts',
          line: 3,
          severity: 'low',
          category: 'style',
          title: 'unresolved marker',
          evidence: '  // TODO: two',
        },
      ],
      usage: { inputBytes: Buffer.byteLength(DIRTY_DIFF, 'utf8'), chunks: 1, cacheHit: false },
    });
  });

  it('returns an empty findings array for a clean diff', async () => {
    const { app, pool } = harness();
    const jobId = (await submit(app, CLEAN_DIFF)).json().jobId as string;

    await pool.onIdle();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/reviews/${jobId}`,
      headers: { authorization: 'Bearer test-token' },
    });

    expect(res.json().status).toBe('done');
    expect(res.json().findings).toEqual([]);
  });

  it('reports a failed job with an error envelope in the body', async () => {
    const { app, pool } = harness();
    // The llm provider is not configured in M4, so the job fails cleanly.
    const jobId = (await submit(app, DIRTY_DIFF, { provider: 'llm' })).json().jobId as string;

    await pool.onIdle();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/reviews/${jobId}`,
      headers: { authorization: 'Bearer test-token' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('failed');
    expect(res.json().error).toEqual({ code: 'internal', message: expect.any(String) });
    expect(res.json()).not.toHaveProperty('findings');
  });

  it('honours maxFindings while leaving usage describing the full scan', async () => {
    const { app, pool } = harness();
    const jobId = (await submit(app, DIRTY_DIFF, { maxFindings: 1 })).json().jobId as string;

    await pool.onIdle();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/reviews/${jobId}`,
      headers: { authorization: 'Bearer test-token' },
    });

    expect(res.json().findings).toHaveLength(1);
    expect(res.json().usage.inputBytes).toBe(Buffer.byteLength(DIRTY_DIFF, 'utf8'));
  });
});

describe('concurrency', () => {
  it('accepts more jobs than the pool width and completes them all', async () => {
    const { app, pool, store } = harness();

    const ids: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      const res = await submit(app, DIRTY_DIFF);
      expect(res.statusCode).toBe(202);
      ids.push(res.json().jobId as string);
    }

    await pool.onIdle();

    for (const id of ids) {
      const job = store.get(id);
      expect(job?.status, id).toBe('done');
      expect(job?.findings).toHaveLength(2);
    }
    expect(new Set(ids).size).toBe(9);
  });

  it('never runs more jobs at once than the configured limit', async () => {
    const config = testConfig();
    const pool = new WorkerPool(config.limits.maxConcurrentJobs);
    const app = buildApp({ config, pool });

    let peak = 0;
    const sample = setInterval(() => {
      peak = Math.max(peak, pool.active);
    }, 0);

    for (let i = 0; i < 12; i += 1) await submit(app, DIRTY_DIFF);
    await pool.onIdle();
    clearInterval(sample);

    expect(peak).toBeLessThanOrEqual(config.limits.maxConcurrentJobs);
  });
});
