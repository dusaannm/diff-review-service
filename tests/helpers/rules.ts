import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { parseDiff } from '../../src/diff/parse.ts';
import { runRules } from '../../src/rules/engine.ts';
import type { Rule } from '../../src/rules/types.ts';
import type { Finding } from '../../src/findings/types.ts';

const FIXTURE_DIR = new URL('../fixtures/rules/', import.meta.url);

export function analyzeDiff(diff: string, rules: Rule[]): Finding[] {
  const parsed = parseDiff(diff);
  if (!parsed.ok) throw new Error(`fixture is not a valid diff: ${parsed.reason}`);
  return runRules(parsed.diff.files, rules);
}

/**
 * Runs a rule against its committed fixture and asserts the findings match the
 * committed expectation exactly — fixture and expectation are written before
 * the rule exists.
 */
export function expectFixtureFindings(name: string, rules: Rule[]): void {
  const diff = readFileSync(new URL(`${name}.diff`, FIXTURE_DIR), 'utf8');
  const expected = JSON.parse(
    readFileSync(new URL(`${name}.expected.json`, FIXTURE_DIR), 'utf8'),
  ) as Finding[];

  expect(analyzeDiff(diff, rules)).toEqual(expected);
}

/** Convenience for one-line negative/positive checks against a single rule. */
export function linesMatching(rule: Rule, addedLines: string[]): string[] {
  const body = addedLines.map((line) => `+${line}`).join('\n');
  const diff = [
    '--- a/probe.ts',
    '+++ b/probe.ts',
    `@@ -1,1 +1,${addedLines.length + 1} @@`,
    ' const anchor = 0;',
    body,
    '',
  ].join('\n');

  return analyzeDiff(diff, [rule]).map((finding) => finding.evidence);
}
