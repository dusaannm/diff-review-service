/**
 * Minimal HTTP client for the conformance harness.
 *
 * This directory imports NOTHING from src/. Every constant the contract fixes
 * is re-declared here, so the harness checks the service against the document
 * rather than against the service's own idea of the document.
 */

export interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  text: string;
  json: <T = unknown>() => T;
}

export interface ClientOptions {
  baseUrl: string;
  token: string;
}

export class TransportError extends Error {
  override readonly cause: unknown;
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = 'TransportError';
    this.cause = cause;
  }
}

/**
 * A client-side model of the service's own token bucket.
 *
 * The harness submits far more than 30 diffs, so without this it trips the
 * limiter it is meant to be testing and then reports the SERVICE as broken —
 * a false failure caused entirely by the client. A conformance client has to
 * respect the limit it is verifying.
 *
 * Starts optimistic (a full bucket) and self-corrects: a 429 means the real
 * bucket was emptier than assumed — typically a re-run inside the same minute —
 * so the estimate is reset to empty and the request is retried after the
 * server's own Retry-After. That makes the harness re-runnable without a wait.
 */
class RateBudget {
  readonly #capacity: number;
  readonly #refillPerSecond: number;
  #tokens: number;
  #lastRefillMs: number;

  constructor(perMinute: number) {
    this.#capacity = perMinute;
    this.#refillPerSecond = perMinute / 60;
    this.#tokens = perMinute;
    this.#lastRefillMs = Date.now();
  }

  #refill(): void {
    const now = Date.now();
    const elapsedSeconds = Math.max(0, now - this.#lastRefillMs) / 1000;
    this.#tokens = Math.min(this.#capacity, this.#tokens + elapsedSeconds * this.#refillPerSecond);
    this.#lastRefillMs = now;
  }

  async take(): Promise<void> {
    for (;;) {
      this.#refill();
      if (this.#tokens >= 1) {
        this.#tokens -= 1;
        return;
      }
      const waitMs = Math.ceil(((1 - this.#tokens) / this.#refillPerSecond) * 1000);
      await sleep(waitMs);
    }
  }

  /** Called after an unexpected 429: the real bucket was emptier than modelled. */
  resync(): void {
    this.#tokens = 0;
    this.#lastRefillMs = Date.now();
  }
}

export class Client {
  readonly baseUrl: string;
  readonly #token: string;
  #budget: RateBudget | undefined;

  constructor({ baseUrl, token }: ClientOptions) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.#token = token;
  }

  /** Enables submission pacing, using the limit the service itself publishes. */
  paceSubmissions(perMinute: number): void {
    this.#budget = new RateBudget(perMinute);
  }

  async request(
    path: string,
    init: {
      method?: string;
      body?: string;
      headers?: Record<string, string>;
      auth?: boolean;
    } = {},
  ): Promise<RawResponse> {
    const { method = 'GET', body, headers = {}, auth = true } = init;

    const requestHeaders: Record<string, string> = { ...headers };
    if (auth) requestHeaders.authorization = `Bearer ${this.#token}`;
    if (body !== undefined && requestHeaders['content-type'] === undefined) {
      requestHeaders['content-type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: requestHeaders,
        ...(body === undefined ? {} : { body }),
      });
    } catch (error) {
      throw new TransportError(`${method} ${path} could not reach the service`, error);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const collected: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      collected[key.toLowerCase()] = value;
    });

    const text = buffer.toString('utf8');
    return {
      status: response.status,
      headers: collected,
      body: buffer,
      text,
      json: <T,>(): T => {
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new Error(`response body is not JSON: ${text.slice(0, 200)}`);
        }
      },
    };
  }

  /**
   * A paced POST. Waits for a modelled token first, and on an unexpected 429
   * resyncs and retries after the server's Retry-After.
   *
   * `unpaced` bypasses both — the rate-limit suite is testing the limiter and
   * must be free to trip it.
   */
  async post(
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    options: { unpaced?: boolean } = {},
  ): Promise<RawResponse> {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const send = (): Promise<RawResponse> =>
      this.request(path, { method: 'POST', body: payload, headers });

    if (options.unpaced === true || this.#budget === undefined) return send();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.#budget.take();
      const response = await send();
      if (response.status !== 429) return response;

      this.#budget.resync();
      const retryAfter = Number(response.headers['retry-after'] ?? '2');
      await sleep((Number.isFinite(retryAfter) ? retryAfter : 2) * 1000);
    }

    // Three paced attempts all rate limited: report it rather than loop.
    return send();
  }

  /** Reads an event-stream to close and returns the raw bytes. */
  stream(path: string): Promise<RawResponse> {
    return this.request(path);
  }
}

/** Splits an SSE body into frames, dropping the trailing empty segment. */
export function frames(body: Buffer): string[] {
  return body
    .toString('utf8')
    .split('\n\n')
    .filter((frame) => frame.length > 0);
}

export interface ParsedFrame {
  event: string;
  data: unknown;
}

export function parseFrames(body: Buffer): ParsedFrame[] {
  return frames(body).map((frame) => {
    const lines = frame.split('\n');
    const event = (lines[0] ?? '').replace(/^event: /, '');
    const data = (lines[1] ?? '').replace(/^data: /, '');
    return { event, data: JSON.parse(data) as unknown };
  });
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
