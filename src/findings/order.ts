import type { Finding } from './types.ts';

/**
 * The contract's ordering: path (lexicographic) -> line (ascending) -> ruleId
 * (lexicographic). Used everywhere findings are emitted — results and streams —
 * so a polled response and a replayed stream agree exactly.
 */
export function compareFindings(a: Finding, b: Finding): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
  return 0;
}

/** Keeps the first occurrence of each `id`. */
export function dedupeById(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  const unique: Finding[] = [];

  for (const finding of findings) {
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    unique.push(finding);
  }

  return unique;
}

/** Canonical form: sorted, then deduplicated. Never mutates the input. */
export function canonicalize(findings: readonly Finding[]): Finding[] {
  return dedupeById([...findings].sort(compareFindings));
}

/**
 * Truncates an ALREADY SORTED list. `usage` is unaffected by this: it always
 * reflects the full scan.
 */
export function truncate(findings: readonly Finding[], maxFindings: number): Finding[] {
  return maxFindings >= findings.length ? [...findings] : findings.slice(0, maxFindings);
}
