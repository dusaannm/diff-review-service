import { describe, expect, it } from 'vitest';
import { mock005 } from '../../../src/rules/mock/mock-005.ts';
import { expectFixtureFindings, linesMatching } from '../../helpers/rules.ts';

describe('MOCK-005 loose null comparison', () => {
  it('has the metadata the contract specifies', () => {
    expect(mock005).toMatchObject({
      id: 'MOCK-005',
      severity: 'medium',
      category: 'correctness',
      title: 'loose null comparison',
    });
  });

  it('matches its fixture exactly', () => {
    expectFixtureFindings('mock-005', [mock005]);
  });

  it('matches == null and != null', () => {
    expect(linesMatching(mock005, ['if (a == null) {', 'if (a != null) {'])).toHaveLength(2);
  });

  it('must not match strict comparisons', () => {
    // The negative lookbehind is the whole point of the specified regex.
    expect(linesMatching(mock005, ['if (a === null) {', 'if (a !== null) {'])).toEqual([]);
  });

  it('matches a non-null assertion followed by loose equality', () => {
    // `a! == null` is TypeScript's non-null assertion and then a LOOSE `==`,
    // so this is a true positive, not a lookbehind failure. The lookbehind
    // only excludes `!` that is part of the operator itself (`!==`).
    expect(linesMatching(mock005, ['if (a! == null) {'])).toHaveLength(1);
  });

  it('requires exactly one space before null', () => {
    expect(linesMatching(mock005, ['if (a ==null) {', 'if (a ==  null) {'])).toEqual([]);
  });

  it('matches "== nullish" — a contract-literal false positive', () => {
    // The specified regex ends at `null` with no trailing boundary, so any
    // identifier starting with "null" is caught. Implemented as written.
    expect(linesMatching(mock005, ['if (a == nullish) {'])).toHaveLength(1);
  });
});
