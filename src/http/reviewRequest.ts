import type { Config, ProviderName } from '../config.ts';
import { PROVIDER_NAMES } from '../config.ts';
import { ApiError } from './errors.ts';

export interface ReviewSubmission {
  diff: string;
  provider: ProviderName;
  maxFindings: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeProvider(raw: unknown, config: Config): ProviderName {
  // Lenient by design: the contract gives no error code for a bad option value,
  // and states that unknown body fields are ignored. An unrecognised provider
  // falls back to the default rather than failing the request.
  return PROVIDER_NAMES.find((name) => name === raw) ?? config.defaults.provider;
}

function normalizeMaxFindings(raw: unknown, config: Config): number {
  // Same leniency. 0 is honoured literally (emit nothing); anything that is not
  // a non-negative integer is treated as absent.
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    return config.defaults.maxFindings;
  }
  return raw;
}

/**
 * Validates and normalizes the POST /v1/reviews body.
 *
 * Only the `diff` field can fail the request, and it fails as `invalid_diff`
 * (422). Structural parseability of the diff text itself is checked separately
 * by the diff parser, which is also part of the 422 gate.
 */
export function parseReviewRequest(body: unknown, config: Config): ReviewSubmission {
  if (!isRecord(body)) {
    throw new ApiError('invalid_diff', 'Request body must be a JSON object.');
  }

  const diff = body.diff;
  if (typeof diff !== 'string' || diff.length === 0) {
    throw new ApiError('invalid_diff', 'Field "diff" must be a non-empty string.');
  }

  const options = isRecord(body.options) ? body.options : {};

  return {
    diff,
    provider: normalizeProvider(options.provider, config),
    maxFindings: normalizeMaxFindings(options.maxFindings, config),
  };
}
