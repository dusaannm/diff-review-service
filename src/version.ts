/**
 * Service version reported by GET /health.
 *
 * Kept as a constant rather than read from package.json at runtime so that the
 * value survives bundling and the dist/ layout unchanged. `tests/http/health.test.ts`
 * asserts it stays in sync with package.json.
 */
export const VERSION = '0.1.0';
