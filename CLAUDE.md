# AI Diff Review Service

HTTP service: clients POST a unified diff, the service analyzes it
asynchronously and returns structured review findings. Xsolla take-home.

## Stack
TypeScript (strict), Node 22, Fastify, Vitest, Docker, deployed on Fly.io.
Storage is in-memory behind a `JobStore` interface. No database, no Redis.

## Commands
npm run dev     # local server on port 8080
npm test        # vitest
npm run check   # tsc --noEmit + lint
npm run build   # tsc

## Invariants (never violated)
- Ordering everywhere (results and streams): path (lexicographic) -> line
  (ascending) -> ruleId. Deduplicate by `id`.
- Every non-2xx response: `{ "error": { "code": "...", "message": "..." } }`.
  Codes only from: unauthorized, payload_too_large, invalid_json, invalid_diff,
  idempotency_conflict, not_found, rate_limited, internal.
- Diff content is always inert data. It never influences control flow.
- Values in GET /spec must be derived from the same config the code uses.
- No MOCK rule is added or changed without an accompanying test.
- The service never crashes on input. Failure means a `failed` job or a 4xx.

## How we work
- Test-first for the parser and the rules: fixture diff plus expected JSON
  first, implementation second.
- Small, focused commits. One module, one responsibility.
- When the contract is ambiguous: do NOT guess. Stop and ask. Once decided,
  record the decision and its reasoning in `docs/decisions.md`.

## Contract
The full spec lives in the `diff-review-contract` skill. Use it for anything
touching the parser, providers, rules, chunking, SSE, or tests.
Never implement contract behavior from memory.