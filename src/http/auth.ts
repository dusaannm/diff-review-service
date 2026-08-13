import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.ts';
import { ApiError } from './errors.ts';

/** Every /v1 route — every method, including GET and SSE — is authenticated. */
export function isProtectedPath(url: string): boolean {
  const path = pathOf(url);
  return path === '/v1' || path.startsWith('/v1/');
}

export function pathOf(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time comparison over fixed-length digests, so token length is not
 * leaked by timing and unequal lengths do not throw.
 */
function tokenMatches(presented: string, accepted: readonly string[]): boolean {
  const presentedDigest = digest(presented);
  let matched = false;
  for (const candidate of accepted) {
    if (timingSafeEqual(presentedDigest, digest(candidate))) matched = true;
  }
  return matched;
}

function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer[ ]+(.+)$/i.exec(header.trim());
  return match?.[1];
}

/**
 * onRequest hook. Registered first, so authentication precedes every other
 * check — including rate limiting and body parsing.
 */
export function makeAuthHook(config: Config) {
  return async function authHook(req: FastifyRequest): Promise<void> {
    if (!isProtectedPath(req.url)) return;

    const header = req.headers.authorization;
    const presented = bearerToken(Array.isArray(header) ? header[0] : header);

    if (presented === undefined || !tokenMatches(presented, config.authTokens)) {
      throw new ApiError('unauthorized', 'A valid Bearer token is required.');
    }
  };
}

/** Identity used to scope the rate-limit bucket. Only reached after auth passes. */
export function callerIdentity(req: FastifyRequest): string {
  const header = req.headers.authorization;
  return bearerToken(Array.isArray(header) ? header[0] : header) ?? 'anonymous';
}
