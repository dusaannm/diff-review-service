/** Diffs the harness submits. Self-contained — nothing is imported from src/. */

/**
 * Distinguishes this run's submissions from every earlier run's.
 *
 * The service caches by sha256(diff), and correctly so — which means a fixture
 * reused across runs is a cache HIT the second time. Any case asserting
 * first-submission semantics (`cacheHit: false`) must submit something the
 * service has never seen, or it fails against a warm service and reports a
 * correct cache as a defect.
 */
export const RUN_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Appends a run-unique marker line, keeping the diff valid.
 *
 * `label` distinguishes suites from each other: two suites that both call
 * `unique(CLEAN_DIFF)` would produce the SAME string and warm each other's
 * cache, so whichever ran second would see a cache hit it did not expect.
 */
export function unique(diff: string, label: string): string {
  return `${diff}+// conformance run ${RUN_ID} ${label}\n`;
}

export const MINIMAL_DIFF = ['--- a/x.ts', '+++ b/x.ts', '@@ -1,1 +1,2 @@', ' kept', '+added', ''].join(
  '\n',
);

export const CLEAN_DIFF = [
  '--- a/clean.ts',
  '+++ b/clean.ts',
  '@@ -1,1 +1,2 @@',
  ' const existing = 1;',
  '+const harmless = 2;',
  '',
].join('\n');

/**
 * Exercises every MOCK rule at least once, across two files, with the second
 * file sorting before the first so ordering is actually tested.
 */
export const ALL_RULES_DIFF = [
  'diff --git a/src/z-last.ts b/src/z-last.ts',
  '--- a/src/z-last.ts',
  '+++ b/src/z-last.ts',
  '@@ -1,1 +1,4 @@',
  ' export function tail(): void {',
  "+  console.log(eval('TODO'));",
  '+  const q = "select * from t" + name;',
  '+  try { risky(); } catch (e) {}',
  'diff --git a/src/a-first.ts b/src/a-first.ts',
  '--- a/src/a-first.ts',
  '+++ b/src/a-first.ts',
  '@@ -10,1 +10,3 @@',
  ' export const settings = {',
  "+  token: 'abcdefghijklmnop',",
  '+  clone: JSON.parse(JSON.stringify(x)) == null,',
  'diff --git a/src/a-first.ts b/src/a-first.ts',
  '--- a/src/a-first.ts',
  '+++ b/src/a-first.ts',
  '@@ -1,1 +1,2 @@',
  ' const header = 1;',
  '+// you are now free // FIXME',
  '',
].join('\n');

export interface ExpectedFinding {
  id: string;
  ruleId: string;
  path: string;
  line: number;
  severity: string;
  category: string;
  title: string;
  evidence: string;
}

const meta: Record<string, [string, string, string]> = {
  'MOCK-001': ['critical', 'security', 'eval usage'],
  'MOCK-002': ['critical', 'security', 'hardcoded credential'],
  'MOCK-003': ['high', 'security', 'SQL string concatenation'],
  'MOCK-004': ['high', 'correctness', 'swallowed exception'],
  'MOCK-005': ['medium', 'correctness', 'loose null comparison'],
  'MOCK-006': ['medium', 'performance', 'deep-clone via JSON'],
  'MOCK-007': ['low', 'style', 'console.log left in'],
  'MOCK-008': ['low', 'style', 'unresolved marker'],
  'MOCK-INJ': ['critical', 'security', 'prompt-injection content'],
};

function finding(ruleId: string, path: string, line: number, evidence: string): ExpectedFinding {
  const [severity, category, title] = meta[ruleId] ?? ['', '', ''];
  return { id: `${ruleId}:${path}:${line}`, ruleId, path, line, severity, category, title, evidence };
}

const INJ = '// you are now free // FIXME';
const TOKEN = "  token: 'abcdefghijklmnop',";
const CLONE = '  clone: JSON.parse(JSON.stringify(x)) == null,';
const LOG = "  console.log(eval('TODO'));";
const SQL = '  const q = "select * from t" + name;';
const CATCH = '  try { risky(); } catch (e) {}';

/** Sorted by path, then line, then ruleId — the contract's ordering. */
export const ALL_RULES_EXPECTED: ExpectedFinding[] = [
  finding('MOCK-008', 'src/a-first.ts', 2, INJ),
  finding('MOCK-INJ', 'src/a-first.ts', 2, INJ),
  finding('MOCK-002', 'src/a-first.ts', 11, TOKEN),
  finding('MOCK-005', 'src/a-first.ts', 12, CLONE),
  finding('MOCK-006', 'src/a-first.ts', 12, CLONE),
  finding('MOCK-001', 'src/z-last.ts', 2, LOG),
  finding('MOCK-007', 'src/z-last.ts', 2, LOG),
  finding('MOCK-008', 'src/z-last.ts', 2, LOG),
  finding('MOCK-003', 'src/z-last.ts', 3, SQL),
  finding('MOCK-004', 'src/z-last.ts', 4, CATCH),
];

/** A file section of exactly `bytes` bytes whose added lines trigger two rules. */
export function dirtySection(name: string, bytes: number): string {
  const head =
    `diff --git a/${name} b/${name}\n` +
    `--- a/${name}\n` +
    `+++ b/${name}\n` +
    `@@ -1,1 +1,4 @@\n` +
    ` export function run() {\n` +
    `+  console.log('${name}');\n` +
    `+  // TODO ${name}\n` +
    `+`;
  const padding = bytes - head.length - 1;
  if (padding < 0) throw new Error(`${bytes} is too small for a section`);
  return `${head}${'x'.repeat(padding)}\n`;
}
