import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { InMemoryJobStore } from '../../src/jobs/store.ts';
import { WorkerPool } from '../../src/jobs/pool.ts';
import { ResultCache, cacheKey } from '../../src/cache/resultCache.ts';
import { IdempotencyStore } from '../../src/idempotency/store.ts';
import { mockProvider } from '../../src/providers/mock.ts';
import type { Provider } from '../../src/providers/types.ts';
import { fetchRaw, listen } from '../helpers/httpClient.ts';

const TOKEN = 'test-token';

const DIRTY_DIFF = [
  '--- a/src/dirty.ts',
  '+++ b/src/dirty.ts',
  '@@ -1,1 +1,4 @@',
  ' export function run() {',
  "+  console.log('one');",
  '+  // TODO: two',
  '+  return eval(code);',
  '',
].join('\n');

const running: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => app.close()));
});

/** Counts how many times analysis actually ran. */
function countingProvider(): { provider: Provider; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    provider: {
      name: 'counting',
      analyze: (files, signal) => {
        calls += 1;
        return mockProvider.analyze(files, signal);
      },
    },
  };
}

async function harness() {
  const config = testConfig();
  const store = new InMemoryJobStore(() => 0);
  const pool = new WorkerPool(config.limits.maxConcurrentJobs);
  const cache = new ResultCache();
  const idempotency = new IdempotencyStore();
  const counter = countingProvider();

  const app = buildApp({
    config,
    store,
    pool,
    cache,
    idempotency,
    providers: { get: () => counter.provider },
  });
  running.push(app);
  const base = await listen(app);

  return { app, base, store, pool, cache, idempotency, analyses: counter.calls };
}

interface PostResult {
  status: number;
  body: { jobId?: string; status?: string; error?: { code: string; message: string } };
}

async function post(
  base: string,
  rawJson: string,
  idempotencyKey?: string,
): Promise<PostResult> {
  const res = await fetchRaw(`${base}/v1/reviews`, {
    token: TOKEN,
    method: 'POST',
    body: rawJson,
    ...(idempotencyKey === undefined ? {} : { headers: { 'idempotency-key': idempotencyKey } }),
  });
  return { status: res.status, body: JSON.parse(res.body.toString('utf8')) as PostResult['body'] };
}

async function get(base: string, jobId: string): Promise<Record<string, unknown>> {
  const res = await fetchRaw(`${base}/v1/reviews/${jobId}`, { token: TOKEN });
  return JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
}

function frames(body: Buffer): string[] {
  return body
    .toString('utf8')
    .split('\n\n')
    .filter((frame) => frame.length > 0);
}

describe('idempotency hashes the raw request bytes', () => {
  it('409s two bodies that differ only in key order', async () => {
    const { base } = await harness();

    // Semantically identical JSON, different bytes.
    const first = JSON.stringify({ diff: DIRTY_DIFF, options: { provider: 'mock' } });
    const reordered = JSON.stringify({ options: { provider: 'mock' }, diff: DIRTY_DIFF });
    expect(JSON.parse(first)).toEqual(JSON.parse(reordered));
    expect(first).not.toBe(reordered);

    expect((await post(base, first, 'key-1')).status).toBe(202);

    const conflict = await post(base, reordered, 'key-1');
    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code).toBe('idempotency_conflict');
  });

  it('409s a body that differs only in insignificant whitespace', async () => {
    const { base } = await harness();
    const compact = JSON.stringify({ diff: DIRTY_DIFF });
    const spaced = JSON.stringify({ diff: DIRTY_DIFF }, null, 2);

    expect((await post(base, compact, 'key-ws')).status).toBe(202);
    expect((await post(base, spaced, 'key-ws')).status).toBe(409);
  });

  it('returns the same jobId for byte-identical retries', async () => {
    const { base } = await harness();
    const body = JSON.stringify({ diff: DIRTY_DIFF });

    const first = await post(base, body, 'key-2');
    const second = await post(base, body, 'key-2');
    const third = await post(base, body, 'key-2');

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body.jobId).toBe(first.body.jobId);
    expect(third.body.jobId).toBe(first.body.jobId);
    expect(second.body.status).toBe('queued');
  });
});

describe('an idempotent replay creates nothing; a cache hit creates a job', () => {
  it('replays without a new job, a new log, or a second pass through the pool', async () => {
    const { base, store, pool, analyses } = await harness();
    const body = JSON.stringify({ diff: DIRTY_DIFF });

    const first = await post(base, body, 'key-3');
    await pool.onIdle();

    const jobId = first.body.jobId!;
    const job = store.get(jobId)!;
    const eventCountAfterFirst = job.events.length;

    const replay = await post(base, body, 'key-3');
    await pool.onIdle();

    expect(replay.body.jobId).toBe(jobId);
    // No second job record.
    expect(store.size()).toBe(1);
    // No second event log, and the first was not extended.
    expect(store.get(jobId)?.events).toHaveLength(eventCountAfterFirst);
    // The work ran exactly once.
    expect(analyses()).toBe(1);
  });

  it('a cache hit creates a NEW job that copies findings without redoing work', async () => {
    const { base, store, pool, analyses } = await harness();
    const body = JSON.stringify({ diff: DIRTY_DIFF });

    const first = await post(base, body);
    await pool.onIdle();
    expect(analyses()).toBe(1);

    const second = await post(base, body);
    await pool.onIdle();

    // A different job...
    expect(second.body.jobId).not.toBe(first.body.jobId);
    expect(store.size()).toBe(2);
    // ...with the same findings, obtained without running the rules again.
    expect(analyses()).toBe(1);

    const original = await get(base, first.body.jobId!);
    const hit = await get(base, second.body.jobId!);

    expect(hit.findings).toEqual(original.findings);
    expect((original.usage as { cacheHit: boolean }).cacheHit).toBe(false);
    expect((hit.usage as { cacheHit: boolean }).cacheHit).toBe(true);
  });

  it('is done immediately on a cache hit, with no pool work outstanding', async () => {
    const { base, pool } = await harness();
    const body = JSON.stringify({ diff: DIRTY_DIFF });

    await post(base, body);
    await pool.onIdle();

    const second = await post(base, body);
    // No await on the pool: the synthesized log is complete before the 202.
    expect(pool.active).toBe(0);
    expect(pool.queued).toBe(0);
    expect((await get(base, second.body.jobId!)).status).toBe('done');
  });

  it('never caches a failed job', async () => {
    const config = testConfig();
    const pool = new WorkerPool(4);
    const cache = new ResultCache();
    const failing: Provider = {
      name: 'failing',
      analyze: () => Promise.reject(new Error('provider exploded')),
    };
    const app = buildApp({ config, pool, cache, providers: { get: () => failing } });
    running.push(app);
    const base = await listen(app);

    await post(base, JSON.stringify({ diff: DIRTY_DIFF }));
    await pool.onIdle();

    expect(cache.size()).toBe(0);
  });
});

describe('a cache-hit log differs from the original in exactly one field', () => {
  it('has byte-identical finding frames and a done frame differing only in cacheHit', async () => {
    const { base, pool } = await harness();
    const body = JSON.stringify({ diff: DIRTY_DIFF });

    const first = await post(base, body);
    await pool.onIdle();
    const second = await post(base, body);
    await pool.onIdle();

    const originalStream = await fetchRaw(`${base}/v1/reviews/${first.body.jobId}/stream`, {
      token: TOKEN,
    });
    const hitStream = await fetchRaw(`${base}/v1/reviews/${second.body.jobId}/stream`, {
      token: TOKEN,
    });

    const originalFrames = frames(originalStream.body);
    const hitFrames = frames(hitStream.body);

    // Same shape of log: queued, running, three findings, done.
    expect(hitFrames).toHaveLength(originalFrames.length);
    expect(hitFrames.map((f) => f.split('\n')[0])).toEqual(
      originalFrames.map((f) => f.split('\n')[0]),
    );

    // Every non-terminal frame is byte-identical, findings included.
    for (let i = 0; i < originalFrames.length - 1; i += 1) {
      expect(hitFrames[i], `frame ${i}`).toBe(originalFrames[i]);
    }

    // The done frames differ, and only in usage.cacheHit.
    const originalDone = originalFrames.at(-1)!;
    const hitDone = hitFrames.at(-1)!;
    expect(hitDone).not.toBe(originalDone);

    const payload = (frame: string): Record<string, unknown> =>
      JSON.parse(frame.split('\n')[1]!.slice('data: '.length)) as Record<string, unknown>;

    const a = payload(originalDone);
    const b = payload(hitDone);
    expect(b.total).toEqual(a.total);
    expect({ ...(b.usage as object), cacheHit: false }).toEqual(a.usage);
    expect((a.usage as { cacheHit: boolean }).cacheHit).toBe(false);
    expect((b.usage as { cacheHit: boolean }).cacheHit).toBe(true);
  });
});

describe('the cache key excludes the idempotency key', () => {
  it('is built from the diff, provider and maxFindings only', () => {
    const base = cacheKey(DIRTY_DIFF, 'mock', 100);

    expect(cacheKey(DIRTY_DIFF, 'mock', 100)).toBe(base);
    expect(cacheKey(DIRTY_DIFF, 'llm', 100)).not.toBe(base);
    expect(cacheKey(DIRTY_DIFF, 'mock', 50)).not.toBe(base);
    expect(cacheKey(`${DIRTY_DIFF}+extra\n`, 'mock', 100)).not.toBe(base);
  });

  it('serves a cache hit across different idempotency keys', async () => {
    const { base, pool, analyses } = await harness();
    const body = JSON.stringify({ diff: DIRTY_DIFF });

    const first = await post(base, body, 'client-a');
    await pool.onIdle();
    const second = await post(base, body, 'client-b');
    await pool.onIdle();

    // Different keys, so different jobs — but the second still hit the cache.
    expect(second.body.jobId).not.toBe(first.body.jobId);
    expect(analyses()).toBe(1);
    expect((await get(base, second.body.jobId!)).usage).toMatchObject({ cacheHit: true });
  });

  it('does not let an idempotency key create a false cache miss', async () => {
    const { base, pool, analyses } = await harness();
    const body = JSON.stringify({ diff: DIRTY_DIFF });

    await post(base, body); // no key at all
    await pool.onIdle();
    const keyed = await post(base, body, 'some-key');
    await pool.onIdle();

    expect(analyses()).toBe(1);
    expect((await get(base, keyed.body.jobId!)).usage).toMatchObject({ cacheHit: true });
  });

  it('treats different maxFindings as different cache entries', async () => {
    const { base, pool, analyses } = await harness();

    await post(base, JSON.stringify({ diff: DIRTY_DIFF, options: { maxFindings: 100 } }));
    await pool.onIdle();
    const narrowed = await post(
      base,
      JSON.stringify({ diff: DIRTY_DIFF, options: { maxFindings: 1 } }),
    );
    await pool.onIdle();

    expect(analyses()).toBe(2);
    const body = await get(base, narrowed.body.jobId!);
    expect(body.usage).toMatchObject({ cacheHit: false });
    expect(body.findings).toHaveLength(1);
  });
});
