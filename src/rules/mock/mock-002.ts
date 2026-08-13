import type { Rule } from '../types.ts';

/**
 * Contract, verbatim:
 *   /(api[_-]?key|secret|token)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i
 *
 * Kept exactly as specified. Note it matches a key name appearing as a
 * substring of a longer identifier (`secretToken`), and a value of exactly 16
 * permitted characters is the boundary case that must match.
 */
const HARDCODED_CREDENTIAL = /(api[_-]?key|secret|token)\s*[:=]\s*['"][A-Za-z0-9_-]{16,}['"]/i;

export const mock002: Rule = {
  id: 'MOCK-002',
  severity: 'critical',
  category: 'security',
  title: 'hardcoded credential',
  matches: (line) => HARDCODED_CREDENTIAL.test(line.text),
};
