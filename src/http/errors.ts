/**
 * The complete error vocabulary. The contract allows these codes and no others,
 * on any non-2xx response the service can emit.
 */
export const ERROR_CODES = [
  'unauthorized',
  'payload_too_large',
  'invalid_json',
  'invalid_diff',
  'idempotency_conflict',
  'not_found',
  'rate_limited',
  'internal',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const STATUS_BY_CODE: Readonly<Record<ErrorCode, number>> = Object.freeze({
  unauthorized: 401,
  payload_too_large: 413,
  invalid_json: 400,
  invalid_diff: 422,
  idempotency_conflict: 409,
  not_found: 404,
  rate_limited: 429,
  internal: 500,
});

export interface ErrorEnvelope {
  error: { code: ErrorCode; message: string };
}

export function envelope(code: ErrorCode, message: string): ErrorEnvelope {
  return { error: { code, message } };
}

export function statusForCode(code: ErrorCode): number {
  return STATUS_BY_CODE[code];
}

/**
 * The only error type route code should throw. Anything else reaching the error
 * handler is a bug and is reported as `internal` with a generic message.
 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;

  constructor(code: ErrorCode, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.statusCode = statusForCode(code);
    this.headers = Object.freeze({ ...headers });
  }
}

/**
 * Maps an HTTP status Fastify produced on its own (bad media type, body limit,
 * unrouted method, …) onto our vocabulary, so a framework-generated failure can
 * never escape with a foreign envelope or a foreign status.
 */
export function codeForFrameworkStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return 'invalid_json';
    case 401:
      return 'unauthorized';
    case 404:
      return 'not_found';
    case 409:
      return 'idempotency_conflict';
    case 413:
      return 'payload_too_large';
    case 415:
      // Unsupported media type is not in our vocabulary; a body we cannot read
      // as JSON is reported as unparseable JSON.
      return 'invalid_json';
    case 422:
      return 'invalid_diff';
    case 429:
      return 'rate_limited';
    default:
      return 'internal';
  }
}
