import type { Rule } from '../types.ts';

/**
 * Contract: the literal `TODO` or `FIXME`, uppercase.
 * Plain substring, no word boundary — see decision R6.
 */
export const mock008: Rule = {
  id: 'MOCK-008',
  severity: 'low',
  category: 'style',
  title: 'unresolved marker',
  matches: (line) => line.text.includes('TODO') || line.text.includes('FIXME'),
};
