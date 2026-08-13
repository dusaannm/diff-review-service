import type { Client} from './client.ts';
import { frames, parseFrames, sleep } from './client.ts';
import type { Recorder} from './harness.ts';
import { check, equal, errorEnvelope, fail, status } from './harness.ts';
import {
  ALL_RULES_DIFF,
  ALL_RULES_EXPECTED,
  CLEAN_DIFF,
  MINIMAL_DIFF,
  dirtySection,
  unique,
} from './fixtures.ts';

const MAX_PAYLOAD_BYTES = 1_048_576;
const CHUNK_BYTES = 65_536;
const RATE_LIMIT_PER_MINUTE = 30;
const DONE_DEADLINE_MS = 30_000;

interface JobBody {
  jobId: string;
  status: string;
  findings?: unknown[];
  error?: { code: string; message: string };
  usage: { inputBytes: number; chunks: number; cacheHit: boolean };
}

async function submit(
  client: Client,
  diff: string,
  options?: unknown,
  headers: Record<string, string> = {},
): Promise<string> {
  const res = await client.post(
    '/v1/reviews',
    options === undefined ? { diff } : { diff, options },
    headers,
  );
  status(res.status, 202, 'POST /v1/reviews');
  const body = res.json<{ jobId: string; status: string }>();
  check(typeof body.jobId === 'string' && body.jobId.length > 0, '202 must carry a jobId');
  equal(body.status, 'queued', '202 status');
  return body.jobId;
}

/** Polls until terminal, enforcing the contract's 30s budget for small diffs. */
async function awaitTerminal(client: Client, jobId: string): Promise<JobBody> {
  const deadline = Date.now() + DONE_DEADLINE_MS;
  let last: JobBody | undefined;

  while (Date.now() < deadline) {
    const res = await client.request(`/v1/reviews/${jobId}`);
    status(res.status, 200, `GET /v1/reviews/${jobId}`);
    last = res.json<JobBody>();
    if (last.status === 'done' || last.status === 'failed') return last;
    await sleep(150);
  }

  fail(`job ${jobId} did not reach a terminal status within ${DONE_DEADLINE_MS}ms (last: ${last?.status})`);
}

export async function runHealthAndSpec(r: Recorder, client: Client): Promise<void> {
  r.suite('health and spec');

  await r.case('GET /health is public and well formed', async () => {
    const res = await client.request('/health', { auth: false });
    status(res.status, 200, 'GET /health');
    const body = res.json<{ status: string; version: string; uptimeSeconds: number }>();
    equal(body.status, 'ok', 'health.status');
    check(/^\d+\.\d+\.\d+/.test(body.version), `health.version must be semver, got ${body.version}`);
    check(typeof body.uptimeSeconds === 'number', 'health.uptimeSeconds must be a number');
    check(body.uptimeSeconds >= 0, 'health.uptimeSeconds must not be negative');
  });

  await r.case('GET /spec is public and matches the contract exactly', async () => {
    const res = await client.request('/spec', { auth: false });
    status(res.status, 200, 'GET /spec');
    equal(res.json(), {
      specVersion: '1.0',
      providers: ['mock', 'llm'],
      limits: {
        maxPayloadBytes: MAX_PAYLOAD_BYTES,
        chunkBytes: CHUNK_BYTES,
        maxConcurrentJobs: 4,
        rateLimitPerMinute: RATE_LIMIT_PER_MINUTE,
      },
    }, '/spec body');
  });

  await r.case('an unknown route uses the error envelope', async () => {
    const res = await client.request('/definitely-not-a-route');
    status(res.status, 404, 'GET /definitely-not-a-route');
    errorEnvelope(res.json(), 'not_found', 'unknown route');
  });
}

export async function runAuth(r: Recorder, client: Client): Promise<void> {
  r.suite('authentication');

  const routes: [string, string][] = [
    ['POST', '/v1/reviews'],
    ['GET', '/v1/reviews/some-id'],
    ['GET', '/v1/reviews/some-id/stream'],
  ];

  for (const [method, path] of routes) {
    await r.case(`${method} ${path} requires a bearer token`, async () => {
      const res = await client.request(path, {
        method,
        auth: false,
        ...(method === 'POST' ? { body: JSON.stringify({ diff: MINIMAL_DIFF }) } : {}),
      });
      status(res.status, 401, `${method} ${path} without a token`);
      errorEnvelope(res.json(), 'unauthorized', 'missing token');
    });

    await r.case(`${method} ${path} rejects a wrong token`, async () => {
      const res = await client.request(path, {
        method,
        auth: false,
        headers: { authorization: 'Bearer definitely-not-the-token' },
        ...(method === 'POST' ? { body: JSON.stringify({ diff: MINIMAL_DIFF }) } : {}),
      });
      status(res.status, 401, `${method} ${path} with a wrong token`);
    });
  }

  await r.case('the SSE route 401s as plain JSON, never an event-stream', async () => {
    const res = await client.request('/v1/reviews/some-id/stream', { auth: false });
    status(res.status, 401, 'unauthenticated stream');
    const contentType = res.headers['content-type'] ?? '';
    check(
      contentType.includes('application/json'),
      `expected JSON content-type, got ${contentType}`,
    );
    check(!contentType.includes('event-stream'), '401 must not be an event-stream');
  });
}

export async function runErrors(r: Recorder, client: Client): Promise<void> {
  r.suite('error envelope and check order');

  await r.case('an oversized body is 413 before it is parsed', async () => {
    const res = await client.post('/v1/reviews', '{'.repeat(MAX_PAYLOAD_BYTES + 1));
    status(res.status, 413, 'oversized body');
    errorEnvelope(res.json(), 'payload_too_large', 'oversized body');
  });

  await r.case('a body of exactly the limit is not 413', async () => {
    const padding = 'a'.repeat(MAX_PAYLOAD_BYTES - '{"diff":""}'.length);
    const payload = `{"diff":"${padding}"}`;
    check(
      Buffer.byteLength(payload, 'utf8') === MAX_PAYLOAD_BYTES,
      'test payload must be exactly at the limit',
    );
    const res = await client.post('/v1/reviews', payload);
    check(res.status !== 413, `expected not-413 at exactly the limit, got ${res.status}`);
  });

  await r.case('malformed JSON is 400 invalid_json', async () => {
    const res = await client.post('/v1/reviews', '{"diff": ');
    status(res.status, 400, 'malformed JSON');
    errorEnvelope(res.json(), 'invalid_json', 'malformed JSON');
  });

  await r.case('a missing or empty diff is 422 invalid_diff', async () => {
    for (const payload of ['{}', '{"diff":""}', '{"diff":123}']) {
      const res = await client.post('/v1/reviews', payload);
      status(res.status, 422, `payload ${payload}`);
      errorEnvelope(res.json(), 'invalid_diff', `payload ${payload}`);
    }
  });

  await r.case('a non-diff string is 422 invalid_diff', async () => {
    for (const diff of ['hello', '--- a/x.ts\n+++ b/x.ts\n', '@@ -1,1 +1,2 @@\n a\n+b\n']) {
      const res = await client.post('/v1/reviews', { diff });
      status(res.status, 422, `diff ${JSON.stringify(diff)}`);
      errorEnvelope(res.json(), 'invalid_diff', 'non-diff input');
    }
  });

  await r.case('an unknown jobId is 404 not_found', async () => {
    const res = await client.request('/v1/reviews/00000000-0000-4000-8000-000000000000');
    status(res.status, 404, 'unknown job');
    errorEnvelope(res.json(), 'not_found', 'unknown job');
  });

  await r.case('an unknown jobId stream is 404 as plain JSON', async () => {
    const res = await client.request('/v1/reviews/00000000-0000-4000-8000-000000000000/stream');
    status(res.status, 404, 'unknown job stream');
    check(
      (res.headers['content-type'] ?? '').includes('application/json'),
      'stream 404 must be JSON',
    );
    errorEnvelope(res.json(), 'not_found', 'unknown job stream');
  });
}

export async function runReviews(r: Recorder, client: Client): Promise<void> {
  r.suite('reviews');

  await r.case('a small diff reaches done within 30s with correct usage', async () => {
    // Run-unique: the service caches by diff hash, so a reused fixture would be
    // a legitimate cache hit on any re-run.
    const diff = unique(CLEAN_DIFF, 'reviews');
    const jobId = await submit(client, diff);
    const body = await awaitTerminal(client, jobId);
    equal(body.status, 'done', 'terminal status');
    equal(body.usage.inputBytes, Buffer.byteLength(diff, 'utf8'), 'usage.inputBytes');
    equal(body.usage.chunks, 1, 'usage.chunks');
    equal(body.usage.cacheHit, false, 'usage.cacheHit on a first submission');
    equal(body.findings, [], 'a clean diff has no findings');
  });

  await r.case('findings omitted until done', async () => {
    const jobId = await submit(client, ALL_RULES_DIFF);
    const res = await client.request(`/v1/reviews/${jobId}`);
    const body = res.json<JobBody>();
    if (body.status !== 'done') {
      check(body.findings === undefined, 'findings must be omitted before done');
    }
    check(body.usage !== undefined, 'usage must be present at every status');
    await awaitTerminal(client, jobId);
  });

  await r.case('every MOCK rule fires, sorted and deduplicated', async () => {
    const jobId = await submit(client, ALL_RULES_DIFF);
    const body = await awaitTerminal(client, jobId);
    equal(body.status, 'done', 'terminal status');
    equal(body.findings, ALL_RULES_EXPECTED, 'findings');
  });

  await r.case('maxFindings truncates without changing usage', async () => {
    const full = await awaitTerminal(client, await submit(client, ALL_RULES_DIFF));
    const limited = await awaitTerminal(
      client,
      await submit(client, ALL_RULES_DIFF, { maxFindings: 3 }),
    );

    equal(limited.findings?.length, 3, 'truncated finding count');
    equal(limited.findings, ALL_RULES_EXPECTED.slice(0, 3), 'truncation keeps the sorted prefix');
    equal(limited.usage.inputBytes, full.usage.inputBytes, 'usage.inputBytes is unaffected');
    equal(limited.usage.chunks, full.usage.chunks, 'usage.chunks is unaffected');
  });

  await r.case('an unknown provider falls back rather than failing the request', async () => {
    const jobId = await submit(client, CLEAN_DIFF, { provider: 'not-a-provider' });
    const body = await awaitTerminal(client, jobId);
    equal(body.status, 'done', 'unknown provider falls back to the default');
  });

  await r.case('unknown body fields are ignored', async () => {
    const res = await client.post('/v1/reviews', {
      diff: CLEAN_DIFF,
      unexpected: 'field',
      options: { provider: 'mock', nonsense: true },
    });
    status(res.status, 202, 'POST with unknown fields');
  });
}

export async function runStream(r: Recorder, client: Client): Promise<void> {
  r.suite('sse');

  await r.case('the stream carries the contract headers', async () => {
    const jobId = await submit(client, ALL_RULES_DIFF);
    await awaitTerminal(client, jobId);
    const res = await client.stream(`/v1/reviews/${jobId}/stream`);

    status(res.status, 200, 'stream');
    check(
      (res.headers['content-type'] ?? '').startsWith('text/event-stream'),
      `content-type: ${res.headers['content-type']}`,
    );
    equal(res.headers['cache-control'], 'no-cache', 'cache-control');
    equal(res.headers['x-accel-buffering'], 'no', 'x-accel-buffering');
  });

  await r.case('a replayed stream carries the whole log, ending with done', async () => {
    const jobId = await submit(client, ALL_RULES_DIFF);
    await awaitTerminal(client, jobId);
    const res = await client.stream(`/v1/reviews/${jobId}/stream`);
    const parsed = parseFrames(res.body);

    check(parsed.length > 0, 'stream produced no frames');
    equal(parsed.at(-1)?.event, 'done', 'the last frame is done');

    const findingFrames = parsed.filter((f) => f.event === 'finding');
    equal(findingFrames.length, ALL_RULES_EXPECTED.length, 'one finding frame per finding');
    equal(
      findingFrames.map((f) => f.data),
      ALL_RULES_EXPECTED,
      'finding frames match the polled findings',
    );

    const done = parsed.at(-1)?.data as { total: number; usage: unknown };
    equal(done.total, ALL_RULES_EXPECTED.length, 'done.total');
    check(done.usage !== undefined, 'done carries usage');
  });

  await r.case('every frame is exactly two lines of valid JSON', async () => {
    const jobId = await submit(client, ALL_RULES_DIFF);
    await awaitTerminal(client, jobId);
    const res = await client.stream(`/v1/reviews/${jobId}/stream`);

    for (const frame of frames(res.body)) {
      const lines = frame.split('\n');
      check(lines.length === 2, `frame is not two lines: ${JSON.stringify(frame.slice(0, 80))}`);
      check((lines[0] ?? '').startsWith('event: '), 'first line must be an event name');
      check((lines[1] ?? '').startsWith('data: '), 'second line must be a data line');
      JSON.parse((lines[1] ?? '').slice('data: '.length));
    }
  });

  await r.case('replay is byte-identical across repeated reads', async () => {
    const jobId = await submit(client, ALL_RULES_DIFF);
    await awaitTerminal(client, jobId);

    const first = await client.stream(`/v1/reviews/${jobId}/stream`);
    const second = await client.stream(`/v1/reviews/${jobId}/stream`);

    check(
      first.body.equals(second.body),
      `two reads of the same finished job differed (${first.body.length} vs ${second.body.length} bytes)`,
    );
  });

  await r.case('connecting at submit yields the same bytes as replaying later', async () => {
    const jobId = await submit(client, ALL_RULES_DIFF);
    // Connect immediately, without waiting for the job to finish.
    const live = await client.stream(`/v1/reviews/${jobId}/stream`);
    await awaitTerminal(client, jobId);
    const replay = await client.stream(`/v1/reviews/${jobId}/stream`);

    check(
      live.body.equals(replay.body),
      'a stream read from submit differed from a replay of the finished job',
    );
  });
}

export async function runChunking(r: Recorder, client: Client): Promise<void> {
  r.suite('chunking');

  await r.case('a diff at exactly 64 KiB is one chunk', async () => {
    const diff = dirtySection('a.ts', 32_768) + dirtySection('b.ts', 32_768);
    check(Buffer.byteLength(diff, 'utf8') === CHUNK_BYTES, 'fixture must be exactly 64 KiB');

    const body = await awaitTerminal(client, await submit(client, diff));
    equal(body.usage.inputBytes, CHUNK_BYTES, 'usage.inputBytes');
    equal(body.usage.chunks, 1, 'usage.chunks at exactly the limit');
  });

  await r.case('one byte past the limit opens a second chunk', async () => {
    const diff = dirtySection('a.ts', 32_768) + dirtySection('b.ts', 32_769);
    const body = await awaitTerminal(client, await submit(client, diff));
    equal(body.usage.chunks, 2, 'usage.chunks one byte past the limit');
  });

  await r.case('chunking does not change the findings', async () => {
    const names = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
    const large = names.map((n) => dirtySection(n, 30_000)).join('');
    const small = names.map((n) => dirtySection(n, 200)).join('');

    const chunked = await awaitTerminal(client, await submit(client, large));
    const unchunked = await awaitTerminal(client, await submit(client, small));

    check(chunked.usage.chunks > 1, `expected a multi-chunk job, got ${chunked.usage.chunks}`);
    equal(unchunked.usage.chunks, 1, 'the small diff must be a single chunk');

    const shape = (body: JobBody): string[] =>
      (body.findings ?? []).map((f) => {
        const finding = f as { path: string; line: number; ruleId: string };
        return `${finding.path}:${finding.line}:${finding.ruleId}`;
      });

    equal(shape(chunked), shape(unchunked), 'findings differ between chunked and unchunked scans');
  });
}

export async function runCacheAndIdempotency(r: Recorder, client: Client): Promise<void> {
  r.suite('cache and idempotency');

  // A diff unique to this run, so a re-run against a warm service still sees a
  // genuine first submission rather than someone else's cache entry.
  const uniqueDiff = unique(CLEAN_DIFF, 'cache');

  await r.case('a repeated diff is a cache hit with a new jobId', async () => {
    const firstId = await submit(client, uniqueDiff);
    const first = await awaitTerminal(client, firstId);
    equal(first.usage.cacheHit, false, 'first submission must be a miss');

    const secondId = await submit(client, uniqueDiff);
    const second = await awaitTerminal(client, secondId);

    check(secondId !== firstId, 'a cache hit must produce a NEW jobId');
    equal(second.usage.cacheHit, true, 'second submission must be a hit');
    equal(second.findings, first.findings, 'a cache hit must copy the findings');
    equal(second.usage.inputBytes, first.usage.inputBytes, 'usage.inputBytes');
    equal(second.usage.chunks, first.usage.chunks, 'usage.chunks');
  });

  await r.case('a cache-hit job streams the same log but for cacheHit', async () => {
    const originalId = await submit(client, `${uniqueDiff}+// stream probe\n`);
    await awaitTerminal(client, originalId);
    const hitId = await submit(client, `${uniqueDiff}+// stream probe\n`);
    await awaitTerminal(client, hitId);

    const original = parseFrames((await client.stream(`/v1/reviews/${originalId}/stream`)).body);
    const hit = parseFrames((await client.stream(`/v1/reviews/${hitId}/stream`)).body);

    equal(
      hit.map((f) => f.event),
      original.map((f) => f.event),
      'the event sequences must match',
    );
    equal(
      hit.filter((f) => f.event === 'finding').map((f) => f.data),
      original.filter((f) => f.event === 'finding').map((f) => f.data),
      'finding frames must be identical',
    );

    const usageOf = (f: { data: unknown } | undefined): Record<string, unknown> =>
      (f?.data as { usage: Record<string, unknown> }).usage;
    const a = usageOf(original.at(-1));
    const b = usageOf(hit.at(-1));
    equal(a.cacheHit, false, 'original usage.cacheHit');
    equal(b.cacheHit, true, 'cache-hit usage.cacheHit');
    equal({ ...b, cacheHit: false }, a, 'the done payloads differ only in cacheHit');
  });

  await r.case('the same key with a byte-identical body returns the same jobId', async () => {
    const key = `conformance-${Date.now()}-same`;
    const body = JSON.stringify({ diff: `${uniqueDiff}+// idem\n` });

    const first = await client.post('/v1/reviews', body, { 'idempotency-key': key });
    status(first.status, 202, 'first submission');
    const second = await client.post('/v1/reviews', body, { 'idempotency-key': key });
    status(second.status, 202, 'replay');

    equal(
      second.json<{ jobId: string }>().jobId,
      first.json<{ jobId: string }>().jobId,
      'an idempotent replay must return the same jobId',
    );
  });

  await r.case('the same key with a different body is 409', async () => {
    const key = `conformance-${Date.now()}-conflict`;
    const first = await client.post('/v1/reviews', JSON.stringify({ diff: uniqueDiff }), {
      'idempotency-key': key,
    });
    status(first.status, 202, 'first submission');

    const conflict = await client.post(
      '/v1/reviews',
      JSON.stringify({ diff: `${uniqueDiff}+// different\n` }),
      { 'idempotency-key': key },
    );
    status(conflict.status, 409, 'conflicting body');
    errorEnvelope(conflict.json(), 'idempotency_conflict', 'conflicting body');
  });

  await r.case('reordered JSON keys are a different body', async () => {
    const key = `conformance-${Date.now()}-order`;
    const diff = `${uniqueDiff}+// order\n`;
    const first = JSON.stringify({ diff, options: { provider: 'mock' } });
    const reordered = JSON.stringify({ options: { provider: 'mock' }, diff });

    status(
      (await client.post('/v1/reviews', first, { 'idempotency-key': key })).status,
      202,
      'first submission',
    );
    const conflict = await client.post('/v1/reviews', reordered, { 'idempotency-key': key });
    status(conflict.status, 409, 'reordered keys must conflict');
  });
}

/**
 * Rate limiting, deliberately last: these cases drain the bucket, so anything
 * after them would see a service that legitimately rejects submissions.
 *
 * Re-runnable: the bucket state is measured first. A partially drained bucket
 * makes the burst case meaningless rather than false, so it is reported
 * inconclusive unless `waitForRefill` is set.
 */
export async function runRateLimit(
  r: Recorder,
  client: Client,
  options: { waitForRefill: boolean },
): Promise<void> {
  r.suite('rate limiting');

  await r.case('GETs are never rate limited', async () => {
    const jobId = await submit(client, CLEAN_DIFF);
    for (let i = 0; i < 40; i += 1) {
      const res = await client.request(`/v1/reviews/${jobId}`);
      status(res.status, 200, `GET #${i}`);
    }
  });

  await r.case('a burst never produces a 5xx', async () => {
    const responses = await Promise.all(
      Array.from({ length: 120 }, () =>
        client.post('/v1/reviews', { diff: MINIMAL_DIFF }, {}, { unpaced: true }),
      ),
    );

    const seen = [...new Set(responses.map((res) => res.status))].sort((a, b) => a - b);
    check(
      seen.every((code) => code === 202 || code === 429),
      `a burst must yield only 202 or 429, saw ${seen.join(', ')}`,
    );
    check(seen.includes(429), 'a burst of 120 must trip the limiter at least once');

    for (const res of responses) {
      if (res.status !== 429) continue;
      errorEnvelope(res.json(), 'rate_limited', '429 body');
      const retryAfter = res.headers['retry-after'];
      check(
        retryAfter !== undefined && /^\d+$/.test(retryAfter),
        `Retry-After must be whole seconds, got ${JSON.stringify(retryAfter)}`,
      );
      check(Number(retryAfter) >= 1, `Retry-After must be at least 1, got ${retryAfter}`);
    }
  });

  // The bucket is now drained by the burst above.
  if (!options.waitForRefill) {
    r.inconclusive(
      'a full burst of 30 is accepted',
      'the bucket was drained by the preceding burst case; re-run with --wait-for-refill ' +
        'to spend ~60s refilling it and decide this case',
    );
    return;
  }

  const refillMs = 62_000;
  await sleep(refillMs);

  await r.case('a full burst of 30 is accepted', async () => {
    const responses = await Promise.all(
      Array.from({ length: RATE_LIMIT_PER_MINUTE }, () =>
        client.post('/v1/reviews', { diff: MINIMAL_DIFF }, {}, { unpaced: true }),
      ),
    );
    const accepted = responses.filter((res) => res.status === 202).length;
    check(
      accepted === RATE_LIMIT_PER_MINUTE,
      `expected all ${RATE_LIMIT_PER_MINUTE} to be accepted from a full bucket, got ${accepted}`,
    );
  });
}
