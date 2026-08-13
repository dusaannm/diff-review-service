import { describe, expect, it } from 'vitest';
import { parseDiff } from '../../../src/diff/parse.ts';
import { runJob } from '../../../src/jobs/lifecycle.ts';
import { InMemoryJobStore } from '../../../src/jobs/store.ts';
import { subscribe } from '../../../src/jobs/events.ts';
import { isTerminal, type JobRecord, type SseEvent } from '../../../src/jobs/types.ts';
import { mockProvider } from '../../../src/providers/mock.ts';
import type { Provider } from '../../../src/providers/types.ts';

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

function makeJob(diff: string, maxFindings = 100): JobRecord {
  const parsed = parseDiff(diff);
  if (!parsed.ok) throw new Error('fixture is not a valid diff');

  return new InMemoryJobStore(() => 0).create({
    provider: 'mock',
    maxFindings,
    cacheKey: 'test-cache-key',
    usage: { inputBytes: parsed.diff.inputBytes, chunks: 1, cacheHit: false },
    chunks: [parsed.diff.files],
  });
}

function names(events: readonly SseEvent[]): string[] {
  return events.map((event) =>
    event.event === 'status' ? `status:${event.data.status}` : event.event,
  );
}

describe('job lifecycle', () => {
  it('logs queued at creation, then running, findings, done', async () => {
    const job = makeJob(DIRTY_DIFF);
    expect(names(job.events)).toEqual(['status:queued']);

    await runJob(job, mockProvider);

    expect(names(job.events)).toEqual([
      'status:queued',
      'status:running',
      'finding',
      'finding',
      'finding',
      'done',
    ]);
    expect(job.status).toBe('done');
  });

  it('never logs a status event for done — the done event is the terminator', async () => {
    const job = makeJob(DIRTY_DIFF);
    await runJob(job, mockProvider);

    expect(names(job.events)).not.toContain('status:done');
  });

  it('emits finding events matching the job findings exactly, in order', async () => {
    const job = makeJob(DIRTY_DIFF);
    await runJob(job, mockProvider);

    const emitted = job.events.flatMap((e) => (e.event === 'finding' ? [e.data] : []));
    expect(emitted).toEqual(job.findings);
  });

  it('assigns sequence numbers matching the log index', async () => {
    const job = makeJob(DIRTY_DIFF);
    await runJob(job, mockProvider);

    expect(job.events.map((e) => e.seq)).toEqual(job.events.map((_, index) => index));
  });
});

describe('event log completeness before status transition', () => {
  /** Records the job's status as observed at the moment each event fired. */
  function statusAtEachEvent(job: JobRecord): { event: string; statusThen: string }[] {
    const observations: { event: string; statusThen: string }[] = [];
    subscribe(job, (event) => {
      observations.push({
        event: event.event === 'status' ? `status:${event.data.status}` : event.event,
        statusThen: job.status,
      });
    });
    return observations;
  }

  it('appends every state\'s events before entering the next state', async () => {
    // The invariant is uniform: the log leads, the status follows. It only
    // MATTERS for terminal transitions (a reader that sees a terminal job stops
    // reading), but holding it everywhere is what makes it checkable by reading
    // the code rather than by reasoning about which transitions are terminal.
    const job = makeJob(DIRTY_DIFF);
    const observations = statusAtEachEvent(job);

    await runJob(job, mockProvider);

    expect(observations.find((o) => o.event === 'status:running')?.statusThen).toBe('queued');
  });

  it('appends the done event while the job is still running', async () => {
    const job = makeJob(DIRTY_DIFF);
    const observations = statusAtEachEvent(job);

    await runJob(job, mockProvider);

    const done = observations.find((o) => o.event === 'done');
    expect(done?.statusThen).toBe('running');
    for (const observation of observations.filter((o) => o.event === 'finding')) {
      expect(observation.statusThen).toBe('running');
    }
  });

  it('appends the failed status event while the job is still running', async () => {
    const failing: Provider = {
      name: 'failing',
      analyze: () => Promise.reject(new Error('provider exploded')),
    };
    const job = makeJob(DIRTY_DIFF);
    const observations = statusAtEachEvent(job);

    await runJob(job, failing);

    const failed = observations.find((o) => o.event === 'status:failed');
    expect(failed?.statusThen).toBe('running');
    expect(job.status).toBe('failed');
    expect(job.error).toEqual({ code: 'internal', message: 'provider exploded' });
    expect(names(job.events)).toEqual(['status:queued', 'status:running', 'status:failed']);
    expect(names(job.events)).not.toContain('done');
  });

  it('delivers done to a reader that drains and subscribes mid-transition', async () => {
    // Mimics exactly what the SSE handler does: drain the log from index 0,
    // then — only if the job is not terminal — subscribe for the rest. The
    // reader attaches on the LAST finding event, the tightest possible moment
    // before the transition. If the status flipped before `done` was appended,
    // this reader would see a terminal job, stop, and miss the event.
    const job = makeJob(DIRTY_DIFF);
    const received: string[] = [];
    let attached = false;

    subscribe(job, (event) => {
      if (attached || event.event !== 'finding') return;
      if (job.events.filter((e) => e.event === 'finding').length < 3) return;
      attached = true;

      for (const logged of job.events) {
        received.push(logged.event === 'status' ? `status:${logged.data.status}` : logged.event);
      }
      const drainedThrough = job.events.length;

      if (!isTerminal(job)) {
        subscribe(job, (later) => {
          if (later.seq < drainedThrough) return;
          received.push(later.event === 'status' ? `status:${later.data.status}` : later.event);
        });
      }
    });

    await runJob(job, mockProvider);

    expect(attached).toBe(true);
    expect(received).toEqual([
      'status:queued',
      'status:running',
      'finding',
      'finding',
      'finding',
      'done',
    ]);
  });
});

describe('maxFindings truncation', () => {
  it('emits the truncated list and reports its length as total', async () => {
    const job = makeJob(DIRTY_DIFF, 2);
    await runJob(job, mockProvider);

    expect(job.findings).toHaveLength(2);
    expect(job.events.filter((e) => e.event === 'finding')).toHaveLength(2);

    const done = job.events.find((e) => e.event === 'done');
    expect(done?.event === 'done' && done.data.total).toBe(2);
  });

  it('leaves usage describing the full scan', async () => {
    const full = makeJob(DIRTY_DIFF);
    const truncated = makeJob(DIRTY_DIFF, 1);

    await runJob(full, mockProvider);
    await runJob(truncated, mockProvider);

    const doneEvent = truncated.events.find((e) => e.event === 'done');
    expect(doneEvent?.event === 'done' && doneEvent.data.usage).toEqual(full.usage);
    expect(truncated.usage.inputBytes).toBe(full.usage.inputBytes);
    expect(truncated.usage.chunks).toBe(full.usage.chunks);
  });

  it('emits nothing when maxFindings is zero, but still reports done', async () => {
    const job = makeJob(DIRTY_DIFF, 0);
    await runJob(job, mockProvider);

    expect(job.findings).toEqual([]);
    expect(names(job.events)).toEqual(['status:queued', 'status:running', 'done']);
    const done = job.events.find((e) => e.event === 'done');
    expect(done?.event === 'done' && done.data.total).toBe(0);
  });
});

describe('chunk grouping does not change results', () => {
  it('produces identical findings however files are grouped', async () => {
    const diff = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,2 @@',
      ' const a = 1;',
      "+console.log('a');",
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,1 +1,2 @@',
      ' const b = 1;',
      '+// TODO b',
      '',
    ].join('\n');

    const parsed = parseDiff(diff);
    if (!parsed.ok) throw new Error('fixture is not a valid diff');
    const store = new InMemoryJobStore(() => 0);
    const usage = { inputBytes: parsed.diff.inputBytes, chunks: 1, cacheHit: false };

    const together = store.create({
      provider: 'mock',
      maxFindings: 100,
      cacheKey: 'test-cache-key',
      usage,
      chunks: [parsed.diff.files],
    });
    const split = store.create({
      provider: 'mock',
      maxFindings: 100,
      cacheKey: 'test-cache-key',
      usage,
      chunks: parsed.diff.files.map((file) => [file]),
    });

    await runJob(together, mockProvider);
    await runJob(split, mockProvider);

    expect(split.findings).toEqual(together.findings);
  });
});
