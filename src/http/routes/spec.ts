import type { FastifyInstance } from 'fastify';
import type { Config, ProviderName } from '../../config.ts';

export interface SpecResponse {
  specVersion: string;
  providers: ProviderName[];
  limits: {
    maxPayloadBytes: number;
    chunkBytes: number;
    maxConcurrentJobs: number;
    rateLimitPerMinute: number;
  };
}

/**
 * Every value is read out of the Config the runtime actually uses. No literal
 * appears here, so /spec cannot drift from behaviour.
 */
export function specResponse(config: Config): SpecResponse {
  return {
    specVersion: config.specVersion,
    providers: [...config.providers],
    limits: {
      maxPayloadBytes: config.limits.maxPayloadBytes,
      chunkBytes: config.limits.chunkBytes,
      maxConcurrentJobs: config.limits.maxConcurrentJobs,
      rateLimitPerMinute: config.limits.rateLimitPerMinute,
    },
  };
}

/** GET /spec — public. */
export function registerSpecRoute(app: FastifyInstance, config: Config): void {
  app.get('/spec', async (): Promise<SpecResponse> => specResponse(config));
}
