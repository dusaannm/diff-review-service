import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../../config.ts';
import { ApiError } from '../errors.ts';
import { parseReviewRequest } from '../reviewRequest.ts';

/**
 * M1: the three /v1/reviews routes exist, are authenticated, rate limited and
 * validated, but do not yet create real jobs. The job store, worker pool and
 * event log arrive in M4; SSE in M5.
 */
export function registerReviewRoutes(app: FastifyInstance, config: Config): void {
  app.post('/v1/reviews', async (req, reply) => {
    const submission = parseReviewRequest(req.body, config);
    void submission; // M2 parses the diff here; M4 creates the job.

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
