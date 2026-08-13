export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const CATEGORIES = ['security', 'correctness', 'performance', 'style'] as const;
export type Category = (typeof CATEGORIES)[number];

/**
 * Field order matches the contract's example so the serialized JSON reads the
 * same way. `id` is always `${ruleId}:${path}:${line}` and is computed by the
 * engine — never supplied by a rule, and never by a model.
 */
export interface Finding {
  id: string;
  ruleId: string;
  path: string;
  line: number;
  severity: Severity;
  category: Category;
  title: string;
  /** The added line with its leading '+' stripped. All other bytes verbatim. */
  evidence: string;
}

export function findingId(ruleId: string, path: string, line: number): string {
  return `${ruleId}:${path}:${line}`;
}
