import type { ProviderName } from '../config.ts';
import { mockProvider } from './mock.ts';
import type { Provider } from './types.ts';

export interface ProviderRegistry {
  get(name: ProviderName): Provider;
}

/**
 * Resolves a provider by name. The `llm` provider arrives in M9; until then a
 * request for it fails the JOB rather than the request, which is already the
 * behaviour the contract requires when the model is unreachable or the API key
 * is missing.
 */
export function createProviderRegistry(): ProviderRegistry {
  return {
    get(name: ProviderName): Provider {
      if (name === 'mock') return mockProvider;

      return {
        name,
        analyze: () =>
          Promise.reject(new Error('The "llm" provider is not configured on this deployment.')),
      };
    },
  };
}
