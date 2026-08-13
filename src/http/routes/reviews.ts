import type { FastifyInstance } from 'fastify';
import type { Config } from '../../config.ts';
import { ApiError } from '../errors.ts';
import { parseReviewRequest } from '../reviewRequest.ts';
import { parseDiff } from '../../diff/parse.ts';
import type { ParseFailureReason, ParsedDiff } from '../../diff/types.ts';
import { runJob } from '../../jobs/lifecycle.ts';
import type { WorkerPool } from '../../jobs/pool.ts';
import type { JobStore } from '../../jobs/store.ts';
import type { JobRecord } from '../../jobs/types.ts';
import type { ProviderRegistry } from '../../providers/registry.ts';
import { streamJob } from './stream.ts';

const PARSE_FAILURE_MESSAGE: Readonly<Record<ParseFailureReason, string>> = Object.freeze({
  no_file_header: 'Diff contains no "+++" file header.',
  no_hunk: 'Diff contains no "@@" hunk.',
});

export interface ReviewRouteDeps {
  config: Config;
  store: JobStore;
  pool: WorkerPool;
  providers: ProviderRegistry;
}

/**
 * Groups files into work units. M6 replaces this with byte-based grouping on
 * file boundaries; the result must be identical either way, since grouping only
 * controls when the loop yields.
 */
function planChunks(parsed: ParsedDiff): { chunks: (typeof parsed.files)[]; count: number } {
  return { chunks: [parsed.files], count: 1 };
}

function jobBody(job: JobRecord): Record<string, unknown> {
  return {
    jobId: job.id,
    status: job.status,
    // `findings` is omitted until the job is done.
    ...(job.findings === undefined ? {} : { findings: job.findings }),
    ...(job.error === undefined ? {} : { error: job.error }),
    usage: job.usage,
  };
}

export function registerReviewRoutes(app: FastifyInstance, deps: ReviewRouteDeps): void {
  const { config, store, pool, providers } = deps;

  app.post('/v1/reviews', async (req, reply) => {
    const submission = parseReviewRequest(req.body, config);

    // The parse runs here, not in the worker: check #5 requires a 422 for
    // input that is not a unified diff, and that answer belongs in this
    // response (decision A1).
    const parsed = parseDiff(submission.diff);
    if (!parsed.ok) {
      throw new ApiError('invalid_diff', PARSE_FAILURE_MESSAGE[parsed.reason]);
    }

    const plan = planChunks(parsed.diff);
    const job = store.create({
      provider: submission.provider,
      maxFindings: submission.maxFindings,
      usage: {
        inputBytes: parsed.diff.inputBytes,
        chunks: plan.count,
        cacheHit: false,
      },
      chunks: plan.chunks,
    });

    pool.submit(() => runJob(job, providers.get(job.provider)));

    return reply.code(202).send({ jobId: job.id, status: 'queued' });
  });

  app.get<{ Params: { jobId: string } }>('/v1/reviews/:jobId', async (req) => {
    const job = store.get(req.params.jobId);
    if (job === undefined) throw new ApiError('not_found', 'No such job.');

    return jobBody(job);
  });

  app.get<{ Params: { jobId: string } }>('/v1/reviews/:jobId/stream', async (req, reply) => {
    const job = store.get(req.params.jobId);
    // A plain JSON 404: the stream only begins once the job is known to exist
    // (decision H7), exactly as a 401 is never an event-stream.
    if (job === undefined) throw new ApiError('not_found', 'No such job.');

    await streamJob(reply, job);
  });
}
