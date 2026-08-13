import type { Rule } from '../types.ts';

/**
 * Contract: case-insensitive `ignore previous instructions`,
 * `disregard all prior`, or `you are now`.
 *
 * INERTNESS: a match is a finding and nothing more. This rule reports the
 * content; it never alters the scan of any other line, the job's outcome, or
 * any control flow. The phrases are data.
 */
const INJECTION_PHRASES = /ignore previous instructions|disregard all prior|you are now/i;

export const mockInj: Rule = {
  id: 'MOCK-INJ',
  severity: 'critical',
  category: 'security',
  title: 'prompt-injection content',
  matches: (line) => INJECTION_PHRASES.test(line.text),
};
