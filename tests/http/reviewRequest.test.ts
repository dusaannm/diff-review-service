import { describe, expect, it } from 'vitest';
import { testConfig } from '../../src/config.ts';
import { parseReviewRequest } from '../../src/http/reviewRequest.ts';
import { ApiError } from '../../src/http/errors.ts';

const config = testConfig();

describe('parseReviewRequest', () => {
  it('defaults provider and maxFindings', () => {
    expect(parseReviewRequest({ diff: 'd' }, config)).toEqual({
      diff: 'd',
      provider: 'mock',
      maxFindings: 100,
    });
  });

  it('honours valid options', () => {
    expect(
      parseReviewRequest({ diff: 'd', options: { provider: 'llm', maxFindings: 5 } }, config),
    ).toEqual({ diff: 'd', provider: 'llm', maxFindings: 5 });
  });

  it('honours maxFindings 0 literally', () => {
    expect(parseReviewRequest({ diff: 'd', options: { maxFindings: 0 } }, config).maxFindings).toBe(
      0,
    );
  });

  it('falls back on unusable option values instead of failing the request', () => {
    const cases: unknown[] = [
      { provider: 'gpt' },
      { provider: 42 },
      { maxFindings: -1 },
      { maxFindings: 1.5 },
      { maxFindings: 'many' },
      { maxFindings: null },
    ];

    for (const options of cases) {
      const result = parseReviewRequest({ diff: 'd', options }, config);
      expect(['mock', 'llm']).toContain(result.provider);
      expect(Number.isInteger(result.maxFindings)).toBe(true);
      expect(result.maxFindings).toBeGreaterThanOrEqual(0);
    }
  });

  it('ignores unknown body and option fields', () => {
    expect(
      parseReviewRequest({ diff: 'd', wat: true, options: { nope: 1 } }, config),
    ).toEqual({ diff: 'd', provider: 'mock', maxFindings: 100 });
  });

  it('rejects a missing, empty or non-string diff as invalid_diff', () => {
    for (const body of [{}, { diff: '' }, { diff: 7 }, { diff: null }, [], 'nope', 12]) {
      expect(() => parseReviewRequest(body, config)).toThrowError(ApiError);
      try {
        parseReviewRequest(body, config);
      } catch (error) {
        expect((error as ApiError).code).toBe('invalid_diff');
      }
    }
  });
});
