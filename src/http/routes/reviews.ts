import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../../config.ts';
import { ApiError } from '../errors.ts';
import { parseReviewRequest } from '../reviewRequest.ts';
import { parseDiff } from '../../diff/parse.ts';
import type { ParseFailureReason } from '../../diff/types.ts';

const PARSE_FAILURE_MESSAGE: Readonly<Record<ParseFailureReason, string>> = Object.freeze({
  no_file_header: 'Diff contains no "+++" file header.',
  no_hunk: 'Diff contains no "@@" hunk.',
});

/**
 * M2: the diff is parsed in the request path, because check #5 requires a 422
 * for input that is not a unified diff and that answer belongs in the response.
 * Job creation still lands in M4.
 */
export function registerReviewRoutes(app: FastifyInstance, config: Config): void {
  app.post('/v1/reviews', async (req, reply) => {
    const submission = parseReviewRequest(req.body, config);

    const parsed = parseDiff(submission.diff);
    if (!parsed.ok) {
      throw new ApiError('invalid_diff', PARSE_FAILURE_MESSAGE[parsed.reason]);
    }

    return reply.code(202).send({ jobId: randomUUID(), status: 'queued' });
  });

  app.get('/v1/reviews/:jobId', async () => {
    throw new ApiError('not_found', 'No such job.');
  });

  app.get('/v1/reviews/:jobId/stream', async () => {
    // Deliberately a plain JSON 404, not an event-stream: the stream only
    // begins once the job is known to exist.
    throw new ApiError('not_found', 'No such job.');
  });
}
