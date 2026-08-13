import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config.ts';
import { type Clock, systemClock } from './util/clock.ts';
import { ApiError, codeForFrameworkStatus, envelope } from './http/errors.ts';
import { makeAuthHook } from './http/auth.ts';
import { RateLimiter, makeRateLimitHook } from './http/rateLimit.ts';
import { fastifyBodyLimit, registerBodyParser } from './http/rawBody.ts';
import { registerHealthRoute } from './http/routes/health.ts';
import { registerSpecRoute } from './http/routes/spec.ts';
import { registerReviewRoutes } from './http/routes/reviews.ts';
import { InMemoryJobStore, type JobStore } from './jobs/store.ts';
import { WorkerPool } from './jobs/pool.ts';
import { createProviderRegistry, type ProviderRegistry } from './providers/registry.ts';
import { ResultCache } from './cache/resultCache.ts';
import { IdempotencyStore } from './idempotency/store.ts';

function statusOf(error: unknown): number {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' ? status : 500;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed.';
}

export interface AppOptions {
  config: Config;
  clock?: Clock;
  logger?: boolean;
  /** Injectable so tests can inspect jobs the routes created. */
  store?: JobStore;
  pool?: WorkerPool;
  providers?: ProviderRegistry;
  cache?: ResultCache;
  idempotency?: IdempotencyStore;
}

export function buildApp({
  config,
  clock = systemClock,
  logger = false,
  store = new InMemoryJobStore(() => clock.now()),
  pool = new WorkerPool(config.limits.maxConcurrentJobs),
  providers = createProviderRegistry(config),
  cache = new ResultCache(),
  idempotency = new IdempotencyStore(),
}: AppOptions): FastifyInstance {
  const app = Fastify({
    logger,
    bodyLimit: fastifyBodyLimit(config),
  });

  const startedAtMs = clock.now();

  registerBodyParser(app, config);

  // Hook order is the contract's check order. Both are onRequest, which runs
  // before Fastify parses the body — so auth precedes rate limiting, and rate
  // limiting precedes the 413/400 body checks.
  app.addHook('onRequest', makeAuthHook(config));
  app.addHook('onRequest', makeRateLimitHook(new RateLimiter(config, clock)));

  // The single place a non-2xx body is shaped. Framework errors are re-mapped
  // into our vocabulary so no foreign envelope can escape.
  app.setErrorHandler((error: unknown, req, reply) => {
    if (error instanceof ApiError) {
      void reply
        .code(error.statusCode)
        .headers(error.headers)
        .send(envelope(error.code, error.message));
      return;
    }

    const status = statusOf(error);
    const code = codeForFrameworkStatus(status);

    if (code === 'internal') {
      // Never leak an unexpected error's message to the caller.
      req.log.error({ err: error }, 'unhandled error');
      void reply.code(500).send(envelope('internal', 'Internal server error.'));
      return;
    }

    void reply.code(status).send(envelope(code, messageOf(error)));
  });

  app.setNotFoundHandler((_req, reply) => {
    void reply.code(404).send(envelope('not_found', 'No such route.'));
  });

  registerHealthRoute(app, config, clock, startedAtMs);
  registerSpecRoute(app, config);
  registerReviewRoutes(app, { config, store, pool, providers, cache, idempotency });

  return app;
}
