import { describe, expect, it } from 'vitest';
import { parseDiff } from '../../../src/diff/parse.ts';
import { runJob } from '../../../src/jobs/lifecycle.ts';
import { InMemoryJobStore } from '../../../src/jobs/store.ts';
import type { JobRecord } from '../../../src/jobs/types.ts';
import type { Provider } from '../../../src/providers/types.ts';

const DIFF = ['--- a/x.ts', '+++ b/x.ts', '@@ -1,1 +1,2 @@', ' kept', '+added', ''].join('\n');

function makeJob(): JobRecord {
  const parsed = parseDiff(DIFF);
  if (!parsed.ok) throw new Error('fixture is not a valid diff');

  return new InMemoryJobStore(() => 0).create({
    provider: 'llm',
    maxFindings: 100,
    cacheKey: 'k',
    usage: { inputBytes: parsed.diff.inputBytes, chunks: 1, cacheHit: false },
    chunks: [parsed.diff.files],
  });
}

/** A provider that never resolves unless its signal aborts. */
function hangingProvider(): { provider: Provider; aborted: () => boolean } {
  let aborted = false;
  return {
    aborted: () => aborted,
    provider: {
      name: 'hanging',
      analyze: (_files, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    },
  };
}

describe('the job owns the timeout, not the stream', () => {
  it('fails a job whose provider hangs, terminating its event log', async () => {
    const job = makeJob();
    const { provider } = hangingProvider();

    await runJob(job, provider, { timeoutMs: 40 });

    expect(job.status).toBe('failed');
    expect(job.error?.code).toBe('internal');
    expect(job.error?.message).toMatch(/exceeded its 40ms budget/);

    // The log is terminal, so every attached stream ends and every later
    // connection replays a complete log rather than hanging again.
    const last = job.events.at(-1);
    expect(last?.event).toBe('status');
    expect(last?.event === 'status' && last.data.status).toBe('failed');
  });

  it('aborts the provider rather than leaving it running', async () => {
    const job = makeJob();
    const { provider, aborted } = hangingProvider();

    await runJob(job, provider, { timeoutMs: 40 });

    expect(aborted()).toBe(true);
  });

  it('does not fire for a job that finishes inside its budget', async () => {
    const job = makeJob();
    const quick: Provider = { name: 'quick', analyze: () => Promise.resolve([]) };

    await runJob(job, quick, { timeoutMs: 5_000 });

    expect(job.status).toBe('done');
    expect(job.findings).toEqual([]);
  });

  it('leaves the timer unable to keep the process alive', async () => {
    // The deadline timer is unref'd and cancelled on success; a leaked handle
    // would hang the test process at exit rather than fail an assertion, so
    // this asserts the cancel path runs at all.
    const job = makeJob();
    const quick: Provider = { name: 'quick', analyze: () => Promise.resolve([]) };

    await runJob(job, quick, { timeoutMs: 60_000 });

    expect(job.status).toBe('done');
  });
});
