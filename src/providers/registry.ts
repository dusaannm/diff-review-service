import type { Config, ProviderName } from '../config.ts';
import { mockProvider } from './mock.ts';
import { createLlmProvider } from './llm.ts';
import type { Provider } from './types.ts';

export interface ProviderRegistry {
  get(name: ProviderName): Provider;
}

/**
 * Resolves a provider by name.
 *
 * Both providers are always constructed. A missing `LLM_API_KEY` is not a
 * startup failure and not a missing provider — it is an error raised when the
 * llm provider is actually asked to analyze something, which the lifecycle
 * turns into a `failed` job. That is what the contract requires.
 */
export function createProviderRegistry(config: Config): ProviderRegistry {
  const llm = createLlmProvider(config.llm);

  return {
    get: (name: ProviderName): Provider => (name === 'mock' ? mockProvider : llm),
  };
}
