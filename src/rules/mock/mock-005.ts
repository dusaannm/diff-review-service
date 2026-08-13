import type { Rule } from '../types.ts';

/**
 * Contract: `== null` or `!= null`, never `=== null` or `!== null`.
 * The regex is specified verbatim; the negative lookbehind is what excludes
 * the strict forms.
 *
 * Note it has no trailing boundary, so `== nullish` matches too. That is the
 * specified behaviour, kept deliberately (see docs/decisions.md R7).
 */
const LOOSE_NULL = /(?<![=!])[=!]= null/;

export const mock005: Rule = {
  id: 'MOCK-005',
  severity: 'medium',
  category: 'correctness',
  title: 'loose null comparison',
  matches: (line) => LOOSE_NULL.test(line.text),
};
