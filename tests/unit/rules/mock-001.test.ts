import { describe, expect, it } from 'vitest';
import { mock001 } from '../../../src/rules/mock/mock-001.ts';
import { expectFixtureFindings, linesMatching } from '../../helpers/rules.ts';

describe('MOCK-001 eval usage', () => {
  it('has the metadata the contract specifies', () => {
    expect(mock001).toMatchObject({
      id: 'MOCK-001',
      severity: 'critical',
      category: 'security',
      title: 'eval usage',
    });
  });

  it('matches its fixture exactly', () => {
    expectFixtureFindings('mock-001', [mock001]);
  });

  it('matches the literal wherever it appears', () => {
    expect(
      linesMatching(mock001, ['eval(code)', 'window.eval(code)', '// eval( in a comment']),
    ).toHaveLength(3);
  });

  it('does not match near misses', () => {
    expect(
      linesMatching(mock001, [
        'const x = evaluation(code);',
        'const y = eval (code);',
        'const z = EVAL(code);',
        'const label = "eval";',
      ]),
    ).toEqual([]);
  });
});
