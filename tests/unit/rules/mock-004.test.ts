import { describe, expect, it } from 'vitest';
import { mock004 } from '../../../src/rules/mock/mock-004.ts';
import { analyzeDiff, expectFixtureFindings } from '../../helpers/rules.ts';

/** Builds a one-hunk diff from explicit ('added' | 'context') lines. */
function diffOf(lines: [kind: '+' | ' ', text: string][]): string {
  const contextCount = lines.filter(([kind]) => kind === ' ').length;
  const body = lines.map(([kind, text]) => `${kind}${text}`).join('\n');
  return [
    '--- a/t.ts',
    '+++ b/t.ts',
    `@@ -1,${contextCount} +1,${lines.length} @@`,
    body,
    '',
  ].join('\n');
}

describe('MOCK-004 swallowed exception', () => {
  it('has the metadata the contract specifies', () => {
    expect(mock004).toMatchObject({
      id: 'MOCK-004',
      severity: 'high',
      category: 'correctness',
      title: 'swallowed exception',
    });
  });

  it('matches its fixture exactly', () => {
    expectFixtureFindings('mock-004', [mock004]);
  });

  it('reports the line the catch sits on, not the braces', () => {
    const findings = analyzeDiff(
      diffOf([
        [' ', 'try {'],
        [' ', '  risky();'],
        ['+', '} catch (e) {'],
        ['+', '}'],
      ]),
      [mock004],
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(3);
    expect(findings[0]?.evidence).toBe('} catch (e) {');
  });

  it('treats whitespace and comments as empty', () => {
    for (const body of ['{}', '{ }', '{ /* ignore */ }', '{ // ignore\n}']) {
      const lines: [kind: '+' | ' ', text: string][] = [[' ', 'try { risky(); }']];
      for (const part of `} catch (e) ${body}`.split('\n')) lines.push(['+', part]);
      expect(analyzeDiff(diffOf(lines), [mock004]), body).toHaveLength(1);
    }
  });

  it('does not match a catch with a statement in it', () => {
    expect(
      analyzeDiff(
        diffOf([
          [' ', 'try { risky(); }'],
          ['+', '} catch (e) {'],
          ['+', '  report(e);'],
          ['+', '}'],
        ]),
        [mock004],
      ),
    ).toEqual([]);
  });

  it('matches an optional catch binding', () => {
    expect(
      analyzeDiff(
        diffOf([
          [' ', 'try { risky(); }'],
          ['+', '} catch {'],
          ['+', '}'],
        ]),
        [mock004],
      ),
    ).toHaveLength(1);
  });

  it('reads a body that spans context lines, but only reports an added catch', () => {
    // The catch line is added; its body lines are context. The block is empty,
    // so it is reported — the body is read from the reconstructed NEW file.
    expect(
      analyzeDiff(
        diffOf([
          [' ', 'try { risky(); }'],
          ['+', '} catch (e) {'],
          [' ', '}'],
        ]),
        [mock004],
      ),
    ).toHaveLength(1);

    // Same block, but the catch line itself is context: not reported.
    expect(
      analyzeDiff(
        diffOf([
          [' ', 'try { risky(); }'],
          [' ', '} catch (e) {'],
          [' ', '}'],
          ['+', 'const unrelated = 1;'],
        ]),
        [mock004],
      ),
    ).toEqual([]);
  });

  it('reports nothing when the closing brace is not visible (decision R4)', () => {
    // The hunk ends before the block closes. Never invent a finding from data
    // we cannot see.
    expect(
      analyzeDiff(
        diffOf([
          [' ', 'try { risky(); }'],
          ['+', '} catch (e) {'],
        ]),
        [mock004],
      ),
    ).toEqual([]);
  });

  it('treats a body containing only a nested block as non-empty', () => {
    // The contract's definition is "nothing but whitespace and comments".
    // A bare block is neither, so it does not count as swallowed.
    expect(
      analyzeDiff(
        diffOf([
          [' ', 'try { risky(); }'],
          ['+', '} catch (e) { {} }'],
        ]),
        [mock004],
      ),
    ).toEqual([]);
  });

  it('treats a body containing only a string literal as non-empty', () => {
    expect(
      analyzeDiff(
        diffOf([
          [' ', 'try { risky(); }'],
          ['+', '} catch (e) { "not a comment" }'],
        ]),
        [mock004],
      ),
    ).toEqual([]);
  });

  it('is not fooled by a brace inside a string or comment in the body', () => {
    expect(
      analyzeDiff(
        diffOf([
          [' ', 'try { risky(); }'],
          ['+', '} catch (e) {'],
          ['+', '  const s = "}";'],
          ['+', '}'],
        ]),
        [mock004],
      ),
    ).toEqual([]);
  });
});
