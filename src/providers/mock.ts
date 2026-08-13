import type { ParsedFile } from '../diff/types.ts';
import type { Finding } from '../findings/types.ts';
import { runRules } from '../rules/engine.ts';
import { MOCK_RULES } from '../rules/mock/index.ts';
import type { Provider } from './types.ts';

/**
 * Deterministic provider: the MOCK rule table and nothing else.
 *
 * No I/O, no randomness, no clock reads. It has no access to any of those —
 * the rules layer cannot import them (decision A3) — so determinism is a
 * property of the module graph rather than a promise in a comment.
 */
export const mockProvider: Provider = {
  name: 'mock',
  analyze: (files: readonly ParsedFile[]): Promise<Finding[]> =>
    Promise.resolve(runRules(files, MOCK_RULES)),
};
