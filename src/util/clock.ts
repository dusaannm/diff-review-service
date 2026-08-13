/**
 * Injectable clock. Every time-dependent behaviour in the service (rate-limit
 * refill, /health uptime) reads time through this interface so tests can drive
 * it deterministically instead of sleeping.
 */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

/** Test double. Time only moves when the test moves it. */
export class FakeClock implements Clock {
  #now: number;

  constructor(start = 0) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  advance(ms: number): void {
    this.#now += ms;
  }
}
