import type { ParsedFile } from '../diff/types.ts';
import { findingId, type Finding } from '../findings/types.ts';
import type { Rule } from './types.ts';

/**
 * Applies every rule to every ADDED line of every file.
 *
 * One finding per rule per line; several rules matching the same line produce
 * several findings with distinct ids. Context lines are never scanned — they
 * exist only so a rule like MOCK-004 can read a block body that spans them.
 *
 * The result is in traversal order. Sorting, deduplication and truncation are
 * separate concerns and live in `findings/order.ts`.
 */
export function runRules(files: readonly ParsedFile[], rules: readonly Rule[]): Finding[] {
  const findings: Finding[] = [];

  for (const file of files) {
    for (const hunk of file.hunks) {
      hunk.lines.forEach((line, index) => {
        if (line.kind !== 'added') return;

        for (const rule of rules) {
          if (!rule.matches(line, { file, hunk, index })) continue;

          findings.push({
            id: findingId(rule.id, file.path, line.newLine),
            ruleId: rule.id,
            path: file.path,
            line: line.newLine,
            severity: rule.severity,
            category: rule.category,
            title: rule.title,
            evidence: line.text,
          });
        }
      });
    }
  }

  return findings;
}
