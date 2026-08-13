import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { InMemoryJobStore } from '../../src/jobs/store.ts';
import { WorkerPool } from '../../src/jobs/pool.ts';

const JSON_HEADERS = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
const CHUNK_BYTES = 65_536;

/** A file section of exactly `bytes`, whose added lines trigger two rules. */
function dirtySection(name: string, bytes: number): string {
  const head =
    `diff --git a/${name} b/${name}\n` +
    `--- a/${name}\n` +
    `+++ b/${name}\n` +
    `@@ -1,1 +1,4 @@\n` +
    ` export function run() {\n` +
    `+  console.log('${name}');\n` +
    `+  // TODO ${name}\n` +
    `+`;
  const padding = bytes - head.length - 1;
  if (padding < 0) throw new Error(`${bytes} too small`);
  return `${head}${'x'.repeat(padding)}\n`;
}

function harness() {
  const config = testConfig();
  const store = new InMemoryJobStore(() => 0);
  const pool = new WorkerPool(config.limits.maxConcurrentJobs);
  return { app: buildApp({ config, store, pool }), store, pool };
}

async function review(diff: string) {
  const { app, pool } = harness();
  const created = await app.inject({
    method: 'POST',
    url: '/v1/reviews',
    headers: JSON_HEADERS,
    payload: { diff },
  });
  expect(created.statusCode).toBe(202);
  const jobId = created.json().jobId as string;

  await pool.onIdle();

  const res = await app.inject({
    method: 'GET',
    url: `/v1/reviews/${jobId}`,
    headers: { authorization: 'Bearer test-token' },
  });
  return res.json() as {
    status: string;
    findings: unknown[];
    usage: { inputBytes: number; chunks: number; cacheHit: boolean };
  };
}

describe('usage.chunks over HTTP', () => {
  it('reports one chunk for a diff at or below the limit', async () => {
    const diff = dirtySection('a.ts', 1_000);
    const body = await review(diff);

    expect(body.usage).toEqual({
      inputBytes: Buffer.byteLength(diff, 'utf8'),
      chunks: 1,
      cacheHit: false,
    });
  });

  it('reports one chunk for a diff of exactly 65536 bytes', async () => {
    const diff = dirtySection('a.ts', 32_768) + dirtySection('b.ts', 32_768);
    expect(Buffer.byteLength(diff, 'utf8')).toBe(CHUNK_BYTES);

    const body = await review(diff);
    expect(body.usage.inputBytes).toBe(CHUNK_BYTES);
    expect(body.usage.chunks).toBe(1);
  });

  it('reports two chunks one byte past the limit', async () => {
    const diff = dirtySection('a.ts', 32_768) + dirtySection('b.ts', 32_769);
    expect(Buffer.byteLength(diff, 'utf8')).toBe(CHUNK_BYTES + 1);

    const body = await review(diff);
    expect(body.usage.chunks).toBe(2);
  });

  it('counts a non-analyzable section toward the plan', async () => {
    const binary =
      'diff --git a/logo.png b/logo.png\n' +
      'index 5555555..6666666 100644\n' +
      'Binary files a/logo.png and b/logo.png differ\n';
    const diff = dirtySection('code.ts', 2_000) + binary;

    const body = await review(diff);

    expect(body.usage.inputBytes).toBe(Buffer.byteLength(diff, 'utf8'));
    expect(body.usage.chunks).toBe(1);
    // Only the analyzable section produced findings.
    expect(body.findings).toHaveLength(2);
  });
});

describe('findings are unaffected by chunking', () => {
  it('matches an unchunked scan of the same content exactly', async () => {
    const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
    const large = files.map((name) => dirtySection(name, 30_000)).join('');
    const small = files.map((name) => dirtySection(name, 200)).join('');

    const chunked = await review(large);
    const unchunked = await review(small);

    expect(chunked.usage.chunks).toBeGreaterThan(1);
    expect(unchunked.usage.chunks).toBe(1);

    // Same findings modulo the padding that only exists to move byte counts:
    // two per file, in the same path/line/rule order.
    const shape = (body: { findings: unknown[] }): unknown =>
      body.findings.map((finding) => {
        const f = finding as { ruleId: string; path: string; line: number };
        return `${f.path}:${f.line}:${f.ruleId}`;
      });

    expect(shape(chunked)).toEqual(shape(unchunked));
    expect(shape(chunked)).toEqual([
      'a.ts:2:MOCK-007',
      'a.ts:3:MOCK-008',
      'b.ts:2:MOCK-007',
      'b.ts:3:MOCK-008',
      'c.ts:2:MOCK-007',
      'c.ts:3:MOCK-008',
      'd.ts:2:MOCK-007',
      'd.ts:3:MOCK-008',
    ]);
  });

  it('completes a multi-chunk job and reports it done', async () => {
    const diff = Array.from({ length: 6 }, (_, i) => dirtySection(`f${i}.ts`, 30_000)).join('');
    const body = await review(diff);

    expect(body.status).toBe('done');
    // Two 30 KB sections fit (60000 <= 65536); a third would not. Six
    // sections therefore pack into three chunks.
    expect(body.usage.chunks).toBe(3);
    expect(body.findings).toHaveLength(12);
  });
});
