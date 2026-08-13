import { describe, expect, it } from 'vitest';
import { mock008 } from '../../../src/rules/mock/mock-008.ts';
import { expectFixtureFindings, linesMatching } from '../../helpers/rules.ts';

describe('MOCK-008 unresolved marker', () => {
  it('has the metadata the contract specifies', () => {
    expect(mock008).toMatchObject({
      id: 'MOCK-008',
      severity: 'low',
      category: 'style',
      title: 'unresolved marker',
    });
  });

  it('matches its fixture exactly', () => {
    expectFixtureFindings('mock-008', [mock008]);
  });

  it('matches TODO and FIXME anywhere on the line', () => {
    expect(
      linesMatching(mock008, ['// TODO', 'const x = 1; // FIXME later', 'TODO at the start']),
    ).toHaveLength(3);
  });

  it('is case sensitive', () => {
    expect(linesMatching(mock008, ['// todo', '// Fixme', '// fixme'])).toEqual([]);
  });

  it('matches substrings, as the contract literally specifies (decision R6)', () => {
    // "the literal TODO" carries no word-boundary qualifier, and the other
    // literal rules are substring matches too. Documented as a known false
    // positive rather than silently tightened.
    expect(linesMatching(mock008, ['const TODOS = [];', 'MASTODON'])).toHaveLength(2);
  });
});
