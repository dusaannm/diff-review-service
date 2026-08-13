import type { Rule } from '../types.ts';

/** Contract: line contains the literal `console.log(`. Case sensitive. */
export const mock007: Rule = {
  id: 'MOCK-007',
  severity: 'low',
  category: 'style',
  title: 'console.log left in',
  matches: (line) => line.text.includes('console.log('),
};
