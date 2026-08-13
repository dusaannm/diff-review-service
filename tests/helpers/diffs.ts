/**
 * The smallest input the contract accepts as a unified diff: one file header
 * and one hunk. Used wherever a test needs a submission to be accepted so it
 * can assert something else (status codes, rate limiting, job lifecycle).
 */
export const MINIMAL_DIFF = ['--- a/x.ts', '+++ b/x.ts', '@@ -1,1 +1,2 @@', ' kept', '+added', ''].join(
  '\n',
);

/** A diff whose added lines trigger no MOCK rule. */
export const CLEAN_DIFF = [
  '--- a/clean.ts',
  '+++ b/clean.ts',
  '@@ -1,1 +1,3 @@',
  ' const existing = 1;',
  '+const harmless = 2;',
  '+export default harmless;',
  '',
].join('\n');
