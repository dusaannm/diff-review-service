import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseDiff } from '../../../src/diff/parse.ts';
import { runRules } from '../../../src/rules/engine.ts';
import { MOCK_RULES } from '../../../src/rules/mock/index.ts';
import { canonicalize, compareFindings, dedupeById, truncate } from '../../../src/findings/order.ts';
import type { Finding } from '../../../src/findings/types.ts';

const FIXTURE = new URL('../../fixtures/rules/', import.meta.url);

function analyze(name: string): Finding[] {
  const diff = readFileSync(new URL(`${name}.diff`, FIXTURE), 'utf8');
  const parsed = parseDiff(diff);
  if (!parsed.ok) throw new Error(`fixture is not a valid diff: ${parsed.reason}`);
  return canonicalize(runRules(parsed.diff.files, MOCK_RULES));
}

describe('the full rule set over a multi-file diff', () => {
  it('produces exactly the expected findings, sorted and deduplicated', () => {
    const expected = JSON.parse(
      readFileSync(new URL('all-rules.expected.json', FIXTURE), 'utf8'),
    ) as Finding[];

    expect(analyze('all-rules')).toEqual(expected);
  });

  it('orders by path, then line, then ruleId', () => {
    const findings = analyze('all-rules');
    const keys = findings.map((f) => [f.path, f.line, f.ruleId] as const);

    // The fixture deliberately lists z-last.ts before a-first.ts, and puts
    // a-first.ts's line 11 hunk before its line 1 hunk.
    expect(keys).toEqual([...keys].sort((a, b) => compareFindings(
      { path: a[0], line: a[1], ruleId: a[2] } as Finding,
      { path: b[0], line: b[1], ruleId: b[2] } as Finding,
    )));
    expect(findings[0]?.path).toBe('src/a-first.ts');
    expect(findings.at(-1)?.path).toBe('src/z-last.ts');
  });

  it('deduplicates the repeated file section by id', () => {
    // all-rules.diff contains src/a-first.ts's first hunk twice, byte for byte.
    const findings = analyze('all-rules');
    expect(new Set(findings.map((f) => f.id)).size).toBe(findings.length);
    expect(findings.filter((f) => f.id === 'MOCK-INJ:src/a-first.ts:2')).toHaveLength(1);
  });

  it('reports several rules on one line as separate findings', () => {
    const findings = analyze('all-rules').filter(
      (f) => f.path === 'src/z-last.ts' && f.line === 2,
    );

    expect(findings.map((f) => f.ruleId)).toEqual(['MOCK-001', 'MOCK-007', 'MOCK-008']);
    // Same line, same evidence, distinct ids.
    expect(new Set(findings.map((f) => f.evidence)).size).toBe(1);
    expect(new Set(findings.map((f) => f.id)).size).toBe(3);
  });
});

describe('ordering helpers', () => {
  const finding = (path: string, line: number, ruleId: string): Finding => ({
    id: `${ruleId}:${path}:${line}`,
    ruleId,
    path,
    line,
    severity: 'low',
    category: 'style',
    title: 't',
    evidence: 'e',
  });

  it('sorts line numbers numerically, not lexicographically', () => {
    const sorted = canonicalize([
      finding('a.ts', 10, 'MOCK-007'),
      finding('a.ts', 9, 'MOCK-007'),
      finding('a.ts', 100, 'MOCK-007'),
    ]);
    expect(sorted.map((f) => f.line)).toEqual([9, 10, 100]);
  });

  it('keeps the first occurrence when deduplicating', () => {
    const first = { ...finding('a.ts', 1, 'MOCK-007'), evidence: 'first' };
    const second = { ...finding('a.ts', 1, 'MOCK-007'), evidence: 'second' };
    expect(dedupeById([first, second])).toEqual([first]);
  });

  it('truncates without touching the input', () => {
    const findings = [finding('a.ts', 1, 'MOCK-001'), finding('a.ts', 2, 'MOCK-001')];
    expect(truncate(findings, 1)).toHaveLength(1);
    expect(truncate(findings, 0)).toEqual([]);
    expect(truncate(findings, 99)).toHaveLength(2);
    expect(findings).toHaveLength(2);
  });

  it('does not mutate the array it sorts', () => {
    const input = [finding('b.ts', 1, 'MOCK-001'), finding('a.ts', 1, 'MOCK-001')];
    const snapshot = [...input];
    canonicalize(input);
    expect(input).toEqual(snapshot);
  });
});
