import type { Rule } from '../types.ts';

/** Contract: line contains the literal `JSON.parse(JSON.stringify(`. */
export const mock006: Rule = {
  id: 'MOCK-006',
  severity: 'medium',
  category: 'performance',
  title: 'deep-clone via JSON',
  matches: (line) => line.text.includes('JSON.parse(JSON.stringify('),
};
