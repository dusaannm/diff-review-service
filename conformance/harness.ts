export type CaseStatus = 'pass' | 'fail' | 'inconclusive';

export interface CaseResult {
  suite: string;
  name: string;
  status: CaseStatus;
  detail?: string;
}

export interface RunReport {
  baseUrl: string;
  startedAt: string;
  durationMs: number;
  results: CaseResult[];
  counts: Record<CaseStatus, number>;
}

export class ConformanceFailure extends Error {}

/** Fails the current case with a message. */
export function fail(message: string): never {
  throw new ConformanceFailure(message);
}

export function check(condition: boolean, message: string): void {
  if (!condition) fail(message);
}

export function equal(actual: unknown, expected: unknown, what: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) fail(`${what}: expected ${e}, got ${a}`);
}

export function status(actual: number, expected: number, what: string): void {
  if (actual !== expected) fail(`${what}: expected HTTP ${expected}, got ${actual}`);
}

/** Every non-2xx must carry this envelope, with a code from the closed set. */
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

export function errorEnvelope(body: unknown, expectedCode: string, what: string): void {
  const envelope = body as { error?: { code?: unknown; message?: unknown } };
  if (typeof envelope?.error !== 'object' || envelope.error === null) {
    fail(`${what}: body has no "error" object: ${JSON.stringify(body)}`);
  }
  const { code, message } = envelope.error;
  if (typeof code !== 'string' || !ERROR_CODES.some((allowed) => allowed === code)) {
    fail(`${what}: error.code ${JSON.stringify(code)} is not in the allowed set`);
  }
  if (code !== expectedCode) fail(`${what}: expected code ${expectedCode}, got ${code}`);
  if (typeof message !== 'string' || message.length === 0) {
    fail(`${what}: error.message must be a non-empty string`);
  }
}

export class Recorder {
  readonly results: CaseResult[] = [];
  #suite = '';

  suite(name: string): void {
    this.#suite = name;
  }

  async case(name: string, body: () => Promise<void>): Promise<void> {
    try {
      await body();
      this.results.push({ suite: this.#suite, name, status: 'pass' });
    } catch (error) {
      this.results.push({
        suite: this.#suite,
        name,
        status: 'fail',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Records a case that could not be decided — distinct from a failure.
   * Used when environment state (a partially drained rate-limit bucket on a
   * re-run) makes an assertion meaningless rather than false.
   */
  inconclusive(name: string, detail: string): void {
    this.results.push({ suite: this.#suite, name, status: 'inconclusive', detail });
  }
}

export function summarize(results: readonly CaseResult[]): Record<CaseStatus, number> {
  return {
    pass: results.filter((r) => r.status === 'pass').length,
    fail: results.filter((r) => r.status === 'fail').length,
    inconclusive: results.filter((r) => r.status === 'inconclusive').length,
  };
}
