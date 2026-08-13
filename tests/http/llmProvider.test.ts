import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { loadConfig, type Config } from '../../src/config.ts';
import { WorkerPool } from '../../src/jobs/pool.ts';
import { InMemoryJobStore } from '../../src/jobs/store.ts';
import { fetchRaw, listen } from '../helpers/httpClient.ts';
import { startFakeLlm, messageWith, type FakeLlm } from '../helpers/fakeLlm.ts';

const TOKEN = 'test-token';

const DIFF = [
  '--- a/src/pay.ts',
  '+++ b/src/pay.ts',
  '@@ -1,1 +1,3 @@',
  ' export function pay() {',
  '+  const key = "sk-live-abcdefghijklmnop";',
  '+  return charge(key);',
  '',
].join('\n');

const running: FastifyInstance[] = [];
let fake: FakeLlm | undefined;

afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => app.close()));
  await fake?.close();
  fake = undefined;
});

function configFor(env: Record<string, string>): Config {
  return loadConfig({ AUTH_TOKEN: TOKEN, ...env });
}

async function harness(config: Config) {
  const store = new InMemoryJobStore(() => 0);
  const pool = new WorkerPool(config.limits.maxConcurrentJobs);
  const app = buildApp({ config, store, pool });
  running.push(app);
  return { app, store, pool, base: await listen(app) };
}

async function reviewWithLlm(base: string, pool: WorkerPool) {
  const created = await fetchRaw(`${base}/v1/reviews`, {
    token: TOKEN,
    method: 'POST',
    body: JSON.stringify({ diff: DIFF, options: { provider: 'llm' } }),
  });
  expect(created.status).toBe(202);
  const { jobId } = JSON.parse(created.body.toString('utf8')) as { jobId: string };

  await pool.onIdle();

  const res = await fetchRaw(`${base}/v1/reviews/${jobId}`, { token: TOKEN });
  return { jobId, body: JSON.parse(res.body.toString('utf8')) as Record<string, unknown> };
}

describe('a missing LLM_API_KEY is a failed job, not a startup crash', () => {
  it('starts and serves /health with no key configured', async () => {
    const { base } = await harness(configFor({}));

    const health = await fetchRaw(`${base}/health`);
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body.toString('utf8'))).toMatchObject({ status: 'ok' });
  });

  it('still advertises llm in /spec', async () => {
    const { base } = await harness(configFor({}));

    const spec = await fetchRaw(`${base}/spec`);
    expect(JSON.parse(spec.body.toString('utf8')).providers).toEqual(['mock', 'llm']);
  });

  it('fails the job with a clear message when llm is requested', async () => {
    const { base, pool } = await harness(configFor({}));

    const { body } = await reviewWithLlm(base, pool);

    expect(body.status).toBe('failed');
    expect(body.error).toEqual({
      code: 'internal',
      message: expect.stringContaining('LLM_API_KEY'),
    });
    expect(body).not.toHaveProperty('findings');
  });

  it('leaves the mock provider working', async () => {
    const { base, pool } = await harness(configFor({}));

    const created = await fetchRaw(`${base}/v1/reviews`, {
      token: TOKEN,
      method: 'POST',
      body: JSON.stringify({ diff: DIFF }),
    });
    const { jobId } = JSON.parse(created.body.toString('utf8')) as { jobId: string };
    await pool.onIdle();

    const res = await fetchRaw(`${base}/v1/reviews/${jobId}`, { token: TOKEN });
    expect(JSON.parse(res.body.toString('utf8')).status).toBe('done');
  });
});

describe('llm jobs end to end', () => {
  it('returns validated findings on the happy path', async () => {
    fake = await startFakeLlm(() => ({
      body: messageWith({
        findings: [
          {
            ruleId: 'LLM-SECURITY',
            path: 'src/pay.ts',
            line: 2,
            severity: 'critical',
            category: 'security',
            title: 'Hardcoded API key',
            evidence: '  const key = "sk-live-abcdefghijklmnop";',
          },
        ],
      }),
    }));

    const { base, pool } = await harness(
      configFor({ LLM_API_KEY: 'k', LLM_BASE_URL: fake.baseUrl }),
    );

    const { body } = await reviewWithLlm(base, pool);

    expect(body.status).toBe('done');
    expect(body.findings).toEqual([
      {
        id: 'LLM-SECURITY:src/pay.ts:2',
        ruleId: 'LLM-SECURITY',
        path: 'src/pay.ts',
        line: 2,
        severity: 'critical',
        category: 'security',
        title: 'Hardcoded API key',
        evidence: '  const key = "sk-live-abcdefghijklmnop";',
      },
    ]);
  });

  it('fails the job when the model is unauthorized', async () => {
    fake = await startFakeLlm(() => ({
      status: 401,
      body: { type: 'error', error: { type: 'authentication_error', message: 'bad key' } },
    }));

    const { base, pool } = await harness(
      configFor({ LLM_API_KEY: 'k', LLM_BASE_URL: fake.baseUrl, LLM_MAX_RETRIES: '1' }),
    );

    const { body } = await reviewWithLlm(base, pool);

    expect(body.status).toBe('failed');
    expect((body.error as { code: string }).code).toBe('internal');
  });

  it('fails the job when the model is unreachable, and the service survives', async () => {
    const { base, pool } = await harness(
      configFor({
        LLM_API_KEY: 'k',
        LLM_BASE_URL: 'http://127.0.0.1:1',
        LLM_MAX_RETRIES: '1',
        LLM_TIMEOUT_MS: '500',
      }),
    );

    const { body } = await reviewWithLlm(base, pool);
    expect(body.status).toBe('failed');

    // The process is still healthy and still serving.
    const health = await fetchRaw(`${base}/health`);
    expect(health.status).toBe(200);
  });

  it('fails the job when the model hangs, via the job timeout guard', async () => {
    // Never responds. The SDK's own timeout would fire first in production;
    // here it is set high so the JOB guard is what trips.
    fake = await startFakeLlm(
      () => new Promise<{ body: unknown }>(() => undefined),
    );

    const config = configFor({ LLM_API_KEY: 'k', LLM_BASE_URL: fake.baseUrl });
    const { base, pool } = await harness({
      ...config,
      limits: { ...config.limits, jobTimeoutMs: 300 },
    });

    const { jobId, body } = await reviewWithLlm(base, pool);

    expect(body.status).toBe('failed');
    expect((body.error as { message: string }).message).toMatch(/exceeded its 300ms budget/);

    // The failure terminated the log, so a stream opened now replays a complete
    // one and ends — rather than hanging the way the request did.
    const stream = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });
    expect(stream.status).toBe(200);
    expect(stream.body.toString('utf8')).toContain('"status":"failed"');
    expect(stream.body.toString('utf8')).not.toContain('event: done');
  });

  it('streams a failed llm job to a client that connected before it failed', async () => {
    fake = await startFakeLlm(
      () => new Promise<{ body: unknown }>(() => undefined),
    );

    const config = configFor({ LLM_API_KEY: 'k', LLM_BASE_URL: fake.baseUrl });
    const { base, pool } = await harness({
      ...config,
      limits: { ...config.limits, jobTimeoutMs: 300 },
    });

    const created = await fetchRaw(`${base}/v1/reviews`, {
      token: TOKEN,
      method: 'POST',
      body: JSON.stringify({ diff: DIFF, options: { provider: 'llm' } }),
    });
    const { jobId } = JSON.parse(created.body.toString('utf8')) as { jobId: string };

    // Connect while the job is still running; the read must terminate on its
    // own when the timeout fails the job.
    const live = await fetchRaw(`${base}/v1/reviews/${jobId}/stream`, { token: TOKEN });

    expect(live.status).toBe(200);
    expect(live.body.toString('utf8')).toContain('"status":"failed"');
    await pool.onIdle();
  });
});
