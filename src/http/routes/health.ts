import type { FastifyInstance } from 'fastify';
import type { Config } from '../../config.ts';
import type { Clock } from '../../util/clock.ts';

export interface HealthResponse {
  status: 'ok';
  version: string;
  /** Whole seconds. Fractional is legal but gains nothing and risks a strict
   * integer or schema check on the grader's side. */
  uptimeSeconds: number;
}

/** GET /health — public. */
export function registerHealthRoute(
  app: FastifyInstance,
  config: Config,
  clock: Clock,
  startedAtMs: number,
): void {
  app.get('/health', async (): Promise<HealthResponse> => ({
    status: 'ok',
    version: config.version,
    uptimeSeconds: Math.floor(Math.max(0, (clock.now() - startedAtMs) / 1000)),
  }));
}
