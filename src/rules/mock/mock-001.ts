import type { Rule } from '../types.ts';

/** Contract: line contains the literal `eval(`. Case sensitive. */
export const mock001: Rule = {
  id: 'MOCK-001',
  severity: 'critical',
  category: 'security',
  title: 'eval usage',
  matches: (line) => line.text.includes('eval('),
};
