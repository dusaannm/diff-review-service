import { describe, expect, it } from 'vitest';
import { mock006 } from '../../../src/rules/mock/mock-006.ts';
import { expectFixtureFindings, linesMatching } from '../../helpers/rules.ts';

describe('MOCK-006 deep-clone via JSON', () => {
  it('has the metadata the contract specifies', () => {
    expect(mock006).toMatchObject({
      id: 'MOCK-006',
      severity: 'medium',
      category: 'performance',
      title: 'deep-clone via JSON',
    });
  });

  it('matches its fixture exactly', () => {
    expectFixtureFindings('mock-006', [mock006]);
  });

  it('matches the exact literal only', () => {
    expect(linesMatching(mock006, ['const c = JSON.parse(JSON.stringify(x));'])).toHaveLength(1);
  });

  it('does not match variations that break the literal', () => {
    expect(
      linesMatching(mock006, [
        // A space anywhere inside the literal breaks it — either paren.
        'const c = JSON.parse( JSON.stringify(x));',
        'const c = JSON.parse(JSON.stringify (x));',
        'const s = JSON.stringify(x);',
        'const p = JSON.parse(text);',
        'const c = structuredClone(x);',
      ]),
    ).toEqual([]);
  });
});
