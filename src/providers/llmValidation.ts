import type { ParsedFile } from '../diff/types.ts';
import { CATEGORIES, SEVERITIES, findingId, type Finding } from '../findings/types.ts';

/**
 * Rule ids the llm provider is allowed to emit. A closed set keeps `id` well
 * formed and sortable under the same ordering rule as the MOCK findings.
 */
export const LLM_RULE_IDS = [
  'LLM-CORRECTNESS',
  'LLM-SECURITY',
  'LLM-PERFORMANCE',
  'LLM-STYLE',
] as const;

export type LlmRuleId = (typeof LLM_RULE_IDS)[number];

export interface ValidationOutcome {
  findings: Finding[];
  /** One entry per dropped finding, for logging. Never returned to the client. */
  dropped: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Narrows an unknown to a member of a literal union at runtime. */
function isMemberOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && allowed.some((candidate) => candidate === value);
}

/**
 * Zero trust: model output is validated exactly like client input.
 *
 * Every returned finding must pass ALL of:
 *   - `ruleId` in the allowed set
 *   - `severity` in the enum
 *   - `category` in the enum
 *   - `path` matches a file actually present in the parsed diff
 *   - `line` is an ADDED line of that file
 *   - `evidence` equals the added line's text exactly
 *
 * Anything failing is DROPPED, never repaired. A mismatched `evidence` means
 * the finding is untrustworthy in the first place; silently correcting it would
 * launder a hallucination into a plausible-looking result.
 *
 * `id` is always recomputed here and never taken from the model.
 *
 * This is also the injection defence: a diff that talks the model into
 * inventing a finding for a file outside the diff produces nothing, because
 * path and line validation reject it.
 */
export function validateLlmFindings(raw: unknown, files: readonly ParsedFile[]): ValidationOutcome {
  const byPath = new Map<string, Map<number, string>>();
  for (const file of files) {
    const lines = new Map<number, string>();
    for (const line of file.addedLines) lines.set(line.newLine, line.text);
    byPath.set(file.path, lines);
  }

  const findings: Finding[] = [];
  const dropped: string[] = [];

  const items = isRecord(raw) && Array.isArray(raw.findings) ? raw.findings : [];

  for (const [index, item] of items.entries()) {
    const drop = (reason: string): void => {
      dropped.push(`finding[${index}]: ${reason}`);
    };

    if (!isRecord(item)) {
      drop('not an object');
      continue;
    }

    const { ruleId, path, line, severity, category, title, evidence } = item;

    if (!isMemberOf(ruleId, LLM_RULE_IDS)) {
      drop('unknown ruleId');
      continue;
    }
    if (!isMemberOf(severity, SEVERITIES)) {
      drop('unknown severity');
      continue;
    }
    if (!isMemberOf(category, CATEGORIES)) {
      drop('unknown category');
      continue;
    }
    if (typeof title !== 'string' || title.length === 0) {
      drop('missing title');
      continue;
    }
    if (typeof path !== 'string') {
      drop('missing path');
      continue;
    }

    const addedLines = byPath.get(path);
    if (addedLines === undefined) {
      drop(`path not in diff: ${path}`);
      continue;
    }
    if (typeof line !== 'number' || !Number.isInteger(line)) {
      drop('line is not an integer');
      continue;
    }

    const actual = addedLines.get(line);
    if (actual === undefined) {
      drop(`line ${line} is not an added line of ${path}`);
      continue;
    }
    if (evidence !== actual) {
      drop(`evidence does not match the added line at ${path}:${line}`);
      continue;
    }

    findings.push({
      // Recomputed server-side; never taken from the model.
      id: findingId(ruleId, path, line),
      ruleId,
      path,
      line,
      severity,
      category,
      title,
      evidence: actual,
    });
  }

  return { findings, dropped };
}
