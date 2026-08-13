import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Config } from '../../config.ts';
import { ApiError } from '../errors.ts';
import { parseReviewRequest } from '../reviewRequest.ts';
import { parseDiff } from '../../diff/parse.ts';
import type { ParseFailureReason } from '../../diff/types.ts';
import { planChunks } from '../../diff/chunk.ts';
import { materializeCachedJob, runJob } from '../../jobs/lifecycle.ts';
import type { WorkerPool } from '../../jobs/pool.ts';
import type { JobStore } from '../../jobs/store.ts';
import type { JobRecord } from '../../jobs/types.ts';
import type { ProviderRegistry } from '../../providers/registry.ts';
import { cacheKey, type ResultCache } from '../../cache/resultCache.ts';
import { hashBody, type IdempotencyStore } from '../../idempotency/store.ts';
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
  cache: ResultCache;
  idempotency: IdempotencyStore;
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

function idempotencyKeyOf(req: FastifyRequest): string | undefined {
  const header = req.headers['idempotency-key'];
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

export function registerReviewRoutes(app: FastifyInstance, deps: ReviewRouteDeps): void {
  const { config, store, pool, providers, cache, idempotency } = deps;

  app.post('/v1/reviews', async (req, reply) => {
    const submission = parseReviewRequest(req.body, config);

    // The parse runs here, not in the worker: check #5 requires a 422 for
    // input that is not a unified diff, and that answer belongs in this
    // response (decision A1).
    const parsed = parseDiff(submission.diff);
    if (!parsed.ok) {
      throw new ApiError('invalid_diff', PARSE_FAILURE_MESSAGE[parsed.reason]);
    }

    // --- idempotency, checked BEFORE the cache -----------------------------
    // A key that hits ends the request here: the same jobId, no new record, no
    // second event log, and nothing submitted to the pool.
    const key = idempotencyKeyOf(req);
    const bodyHash = hashBody(req.rawBody);

    if (key !== undefined) {
      const seen = idempotency.get(key);
      if (seen !== undefined) {
        if (seen.bodyHash !== bodyHash) {
          throw new ApiError(
            'idempotency_conflict',
            'This Idempotency-Key was already used with a different request body.',
          );
        }
        // Decision H6: the 202 body is a fixed documented shape, not a live
        // status read. Real status comes from GET.
        return reply.code(202).send({ jobId: seen.jobId, status: 'queued' });
      }
    }

    // --- cache -------------------------------------------------------------
    const plan = planChunks(parsed.diff, config.limits.chunkBytes);
    const resultKey = cacheKey(submission.diff, submission.provider, submission.maxFindings);
    const cached = cache.get(resultKey);

    const job = store.create({
      provider: submission.provider,
      maxFindings: submission.maxFindings,
      cacheKey: resultKey,
      usage: {
        inputBytes: parsed.diff.inputBytes,
        chunks: plan.length,
        cacheHit: cached !== undefined,
      },
      chunks: plan.map((chunk) => chunk.files),
    });

    if (cached === undefined) {
      pool.submit(() =>
        runJob(job, providers.get(job.provider), {
          timeoutMs: config.limits.jobTimeoutMs,
          onSuccess: (completed, allFindings) => cache.set(completed.cacheKey, allFindings),
        }),
      );
    } else {
      // A hit is still a real job with its own jobId — it just skips the work.
      // Its log is synthesized now, so it is already complete when the 202 is
      // sent and a client connecting immediately replays the whole thing.
      materializeCachedJob(job, cached);
    }

    if (key !== undefined) idempotency.remember(key, bodyHash, job.id);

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
