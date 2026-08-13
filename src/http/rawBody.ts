import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import { ApiError } from './errors.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * The exact bytes the client sent.
     *
     * Idempotency compares bodies byte for byte, so the parsed object will not
     * do: two JSON documents carrying the same fields in a different key order
     * are the same object and different bodies.
     */
    rawBody?: Buffer;
  }
}

/**
 * Body handling for the whole service.
 *
 * The contract fixes the check order: payload size (measured on the RAW bytes,
 * before any parse) comes before JSON validity. Fastify's own `bodyLimit`
 * produces its own error shape and its own boundary semantics, so we do the
 * measurement ourselves and keep Fastify's limit one byte above ours purely as
 * a memory guard for absurd uploads.
 *
 * A single parser is registered for every content type. A request with a
 * non-JSON or missing content type therefore fails as `invalid_json` rather
 * than as a 415, which is not in the contract's error vocabulary.
 */
export function registerBodyParser(app: FastifyInstance, config: Config): void {
  const { maxPayloadBytes } = config.limits;

  app.removeAllContentTypeParsers();

  app.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body: Buffer, done) => {
    // Retained before any validation so later stages compare what was actually
    // received, not a re-serialization of it.
    req.rawBody = body;

    if (body.length > maxPayloadBytes) {
      done(
        new ApiError(
          'payload_too_large',
          `Request body exceeds the ${maxPayloadBytes} byte limit.`,
        ),
        undefined,
      );
      return;
    }

    if (body.length === 0) {
      done(new ApiError('invalid_json', 'Request body is empty.'), undefined);
      return;
    }

    try {
      done(null, JSON.parse(body.toString('utf8')) as unknown);
    } catch {
      done(new ApiError('invalid_json', 'Request body is not valid JSON.'), undefined);
    }
  });
}

/** Fastify's own buffering cap: one byte past ours, so our check always fires first. */
export function fastifyBodyLimit(config: Config): number {
  return config.limits.maxPayloadBytes + 1;
}
