import { VERSION } from './version.ts';

export const PROVIDER_NAMES = ['mock', 'llm'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export interface Limits {
  maxPayloadBytes: number;
  chunkBytes: number;
  maxConcurrentJobs: number;
  rateLimitPerMinute: number;
  /**
   * Wall-clock budget for one job's analysis. NOT published by /spec — it is
   * not part of the contract's limits object. Derived from the llm provider's
   * timeout and retry budget rather than chosen independently, so a hung
   * provider always trips its own timeout first and the job guard is the
   * backstop.
   */
  jobTimeoutMs: number;
}

export interface LlmConfig {
  apiKey: string | undefined;
  model: string;
  baseUrl: string;
  timeoutMs: number;
  maxRetries: number;
}

export interface Config {
  port: number;
  host: string;
  /** Accepted bearer tokens. Empty means the service refuses to start. */
  authTokens: readonly string[];
  version: string;
  specVersion: string;
  providers: readonly ProviderName[];
  limits: Limits;
  defaults: {
    provider: ProviderName;
    maxFindings: number;
  };
  llm: LlmConfig;
}

/**
 * Contract defaults. These are the values GET /spec is required to publish;
 * every one of them is read back out of the Config at runtime rather than
 * re-typed at the point of use, so /spec can never drift from behaviour.
 */
const DEFAULT_LIMITS: Limits = {
  maxPayloadBytes: 1_048_576,
  chunkBytes: 65_536,
  maxConcurrentJobs: 4,
  rateLimitPerMinute: 30,
  jobTimeoutMs: 65_000,
};

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function tokensFromEnv(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env.AUTH_TOKEN ?? env.AUTH_TOKENS ?? '';
  return Object.freeze(
    raw
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t.length > 0),
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const limits: Limits = {
    maxPayloadBytes: intFromEnv(env, 'MAX_PAYLOAD_BYTES', DEFAULT_LIMITS.maxPayloadBytes),
    chunkBytes: intFromEnv(env, 'CHUNK_BYTES', DEFAULT_LIMITS.chunkBytes),
    maxConcurrentJobs: intFromEnv(env, 'MAX_CONCURRENT_JOBS', DEFAULT_LIMITS.maxConcurrentJobs),
    rateLimitPerMinute: intFromEnv(env, 'RATE_LIMIT_PER_MINUTE', DEFAULT_LIMITS.rateLimitPerMinute),
    jobTimeoutMs: 0, // replaced below, once the llm budget is known
  };

  const llmTimeoutMs = intFromEnv(env, 'LLM_TIMEOUT_MS', 20_000);
  const llmMaxRetries = intFromEnv(env, 'LLM_MAX_RETRIES', 2);
  // One attempt plus its retries, plus slack for connection setup between them.
  limits.jobTimeoutMs = llmTimeoutMs * (llmMaxRetries + 1) + 5_000;

  return Object.freeze({
    port: intFromEnv(env, 'PORT', 8080),
    host: env.HOST ?? '0.0.0.0',
    authTokens: tokensFromEnv(env),
    version: VERSION,
    specVersion: '1.0',
    providers: PROVIDER_NAMES,
    limits: Object.freeze(limits),
    defaults: Object.freeze({
      provider: 'mock' as const,
      maxFindings: 100,
    }),
    llm: Object.freeze({
      // Absent key is NOT a startup failure. It becomes a failed job if and
      // when the llm provider is actually requested.
      apiKey: env.LLM_API_KEY,
      model: env.LLM_MODEL ?? 'claude-opus-5',
      baseUrl: env.LLM_BASE_URL ?? 'https://api.anthropic.com',
      timeoutMs: llmTimeoutMs,
      maxRetries: llmMaxRetries,
    }),
  });
}

/** Config for tests: contract defaults plus a known token. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return Object.freeze({ ...loadConfig({ AUTH_TOKEN: 'test-token' }), ...overrides });
}
