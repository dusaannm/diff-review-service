import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { WorkerPool } from '../../src/jobs/pool.ts';
import { InMemoryJobStore } from '../../src/jobs/store.ts';
import { mockProvider } from '../../src/providers/mock.ts';
import type { Provider } from '../../src/providers/types.ts';
import type { ProviderRegistry } from '../../src/providers/registry.ts';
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

const ADVERSARIAL_DIFF = readFileSync(
  new URL('../fixtures/rules/adversarial-evidence.diff', import.meta.url),
  'utf8',
);

const running: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => app.close()));
});

/** A provider whose analysis can be held open, so a job stays observably running. */
function gatedProvider(): { provider: Provider; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    release,
    provider: {
      name: 'gated',
      analyze: async (files, signal) => {
        await gate;
        return mockProvider.analyze(files, signal);
      },
    },
  };
}

function registryOf(provider: Provider): ProviderRegistry {
  return { get: () => provider };
}

async function harness(provider: Provider = mockProvider) {
  const config = testConfig();
  const store = new InMemoryJobStore(() => 0);
  const pool = new WorkerPool(config.limits.maxConcurrentJobs);
  const app = buildApp({ config, store, pool, providers: registryOf(provider) });
  running.push(app);
  const base = await listen(app);
  return { app, base, store, pool };
}

async function submit(base: string, diff: string, options?: unknown): Promise<string> {
  const res = await fetchRaw(`${base}/v1/reviews`, {
    token: TOKEN,
    method: 'POST',
    body: JSON.stringify(options === undefined ? { diff } : { diff, options }),
  });
  expect(res.status).toBe(202);
  return (JSON.parse(res.body.toString('utf8')) as { jobId: string }).jobId;
}

function frames(body: Buffer): string[] {
  return body
    .toString('utf8')
    .split('\n\n')
    .filter((frame) => frame.length > 0);
}

describe('GET /v1/reviews/:jobId/stream headers', () => {
  it('sends the event-stream headers the contract requires', async () => {
    const { base, pool } = await harness();
    const jobId = await submit(base, DIRTY_DIFF);
    await pool.onIdle();

    const res = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['x-accel-buffering']).toBe('no');
  });

  it('404s an unknown job as plain JSON, never as an event-stream', async () => {
    const { base } = await harness();

    const res = await fetchRaw(`${base}/v1/reviews/does-not-exist/stream`, { token: TOKEN });

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      error: { code: 'not_found', message: expect.any(String) },
    });
  });

  it('401s without a token as plain JSON', async () => {
    const { base, pool } = await harness();
    const jobId = await submit(base, DIRTY_DIFF);
    await pool.onIdle();

    const res = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`);

    expect(res.status).toBe(401);
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });
});

describe('replay is byte-identical to live', () => {
  it('produces the same bytes whether connected after completion or during', async () => {
    const gate = gatedProvider();
    const { base, pool, store } = await harness(gate.provider);
    const jobId = await submit(base, DIRTY_DIFF);

    // (B) connect while the job is demonstrably not finished, and read to close.
    const livePromise = fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(store.get(jobId)?.status).toBe('running');

    gate.release();
    const live = await livePromise;
    await pool.onIdle();

    // (A) same job, now terminal: connect and read to close.
    const replay = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });

    expect(replay.status).toBe(200);
    expect(live.status).toBe(200);
    // The assertion that matters: identical bytes, not merely equivalent events.
    expect(Buffer.compare(replay.body, live.body)).toBe(0);
    expect(replay.body.equals(live.body)).toBe(true);
    expect(replay.body.length).toBeGreaterThan(0);
  });

  it('replays identically however many times it is read', async () => {
    const { base, pool } = await harness();
    const jobId = await submit(base, DIRTY_DIFF);
    await pool.onIdle();

    const first = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });
    const second = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });
    const third = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });

    expect(second.body.equals(first.body)).toBe(true);
    expect(third.body.equals(first.body)).toBe(true);
  });

  it('carries the whole log: queued, running, one frame per finding, done', async () => {
    const { base, pool } = await harness();
    const jobId = await submit(base, DIRTY_DIFF);
    await pool.onIdle();

    const res = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });
    const parsed = frames(res.body).map((frame) => {
      const [head, data] = frame.split('\n');
      return { event: head?.replace('event: ', ''), data: JSON.parse(data?.replace('data: ', '') ?? 'null') as unknown };
    });

    expect(parsed.map((f) => f.event)).toEqual([
      'status',
      'status',
      'finding',
      'finding',
      'finding',
      'done',
    ]);
    expect(parsed[0]?.data).toEqual({ status: 'queued' });
    expect(parsed[1]?.data).toEqual({ status: 'running' });
    expect(parsed.at(-1)?.data).toEqual({
      total: 3,
      usage: { inputBytes: Buffer.byteLength(DIRTY_DIFF, 'utf8'), chunks: 1, cacheHit: false },
    });
  });

  it('ends a failed job with status:failed and never a done event', async () => {
    const failing: Provider = {
      name: 'failing',
      analyze: () => Promise.reject(new Error('provider exploded')),
    };
    const { base, pool } = await harness(failing);
    const jobId = await submit(base, DIRTY_DIFF);
    await pool.onIdle();

    const res = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });
    const text = res.body.toString('utf8');

    expect(frames(res.body)).toHaveLength(3);
    expect(text).toContain('"status":"failed"');
    expect(text).toContain('provider exploded');
    expect(text).not.toContain('event: done');
  });
});

describe('framing', () => {
  it('delivers every event as its own frame off the socket, done included', async () => {
    const { base, pool } = await harness();
    const jobId = await submit(base, DIRTY_DIFF);
    await pool.onIdle();

    const res = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });

    // One socket chunk per event: the terminal event left the server on its
    // own rather than coalesced with the findings before it.
    expect(res.chunks).toHaveLength(frames(res.body).length);
    expect(res.chunks.at(-1)?.toString('utf8').startsWith('event: done\n')).toBe(true);

    // NOTE: this assertion holds on loopback regardless of the handler's
    // write pacing or setNoDelay — measured across all four combinations,
    // because Node emits one chunk per res.write() here. It is a real
    // regression test against buffering the whole response, but it does not by
    // itself demonstrate that the pacing is load-bearing. See flushTick.
  });

  it('never lets adversarial evidence forge or truncate a frame', async () => {
    const { base, pool } = await harness();
    const jobId = await submit(base, ADVERSARIAL_DIFF);
    await pool.onIdle();

    const res = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });
    const text = res.body.toString('utf8');
    const all = frames(res.body);

    // Every frame is exactly two lines: the event name and one data line.
    for (const frame of all) {
      const lines = frame.split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]?.startsWith('event: ')).toBe(true);
      expect(lines[1]?.startsWith('data: ')).toBe(true);
      expect(() => JSON.parse(lines[1]!.slice('data: '.length))).not.toThrow();
    }

    // Exactly one done event, and it is the last frame — the evidence
    // containing `event: done` and `data: {"total":99}` forged nothing.
    expect(all.filter((f) => f.startsWith('event: done'))).toHaveLength(1);
    expect(all.at(-1)?.startsWith('event: done')).toBe(true);
    expect(text).not.toContain('"total":99');

    // The carriage return survived into evidence, escaped rather than raw.
    expect(text).toContain('\\r');
    const findings = all
      .filter((f) => f.startsWith('event: finding'))
      .map((f) => JSON.parse(f.split('\n')[1]!.slice('data: '.length)) as { evidence: string });
    expect(findings.some((f) => f.evidence.endsWith('\r'))).toBe(true);
    expect(findings.some((f) => f.evidence.startsWith('data: '))).toBe(true);
    expect(findings.some((f) => f.evidence.startsWith('event: '))).toBe(true);
  });
});
