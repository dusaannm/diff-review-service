import { describe, expect, it } from 'vitest';
import { mock007 } from '../../../src/rules/mock/mock-007.ts';
import { expectFixtureFindings, linesMatching } from '../../helpers/rules.ts';

describe('MOCK-007 console.log left in', () => {
  it('has the metadata the contract specifies', () => {
    expect(mock007).toMatchObject({
      id: 'MOCK-007',
      severity: 'low',
      category: 'style',
      title: 'console.log left in',
    });
  });

  it('matches its fixture exactly', () => {
    expectFixtureFindings('mock-007', [mock007]);
  });

  it('matches the literal wherever it appears, including inside a comment', () => {
    expect(
      linesMatching(mock007, [
        "console.log('plain');",
        "  console.log('indented');",
        "// console.log('commented');",
        "if (x) { console.log('inline'); }",
      ]),
    ).toHaveLength(4);
  });

  it('does not match near misses', () => {
    expect(
      linesMatching(mock007, [
        "logger.log('not console');",
        "console.logger('paren not adjacent');",
        "console.log ('space before paren');",
        "console.warn('different method');",
        "CONSOLE.LOG('wrong case');",
        'const consoleLog = 1;',
      ]),
    ).toEqual([]);
  });
});
