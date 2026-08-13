---
name: diff-review-contract
description: Full spec for the AI diff review service - HTTP contract, error
  taxonomy, MOCK-001 through MOCK-INJ rules, finding object shape, ordering,
  file-boundary chunking, caching vs idempotency, rate limiting, SSE replay.
  Use when writing or changing the parser, providers, rules, chunker, routes,
  tests, or the conformance harness.
---

# Diff review contract

Every value here is normative. If the code disagrees with this document,
the code is wrong.

## Endpoints

### GET /health (public)
200 -> `{ "status": "ok", "version": "<semver>", "uptimeSeconds": <number> }`

### GET /spec (public)
200 ->
```json
{
  "specVersion": "1.0",
  "providers": ["mock", "llm"],
  "limits": {
    "maxPayloadBytes": 1048576,
    "chunkBytes": 65536,
    "maxConcurrentJobs": 4,
    "rateLimitPerMinute": 30
  }
}
```
These numbers must be derived from the same configuration object the runtime
actually uses. Never a hardcoded literal that can drift from behavior.

### Authentication
All `/v1/*` routes — every method, including GET and SSE — require
`Authorization: Bearer <token>`. Missing or wrong -> 401 `unauthorized` as
plain JSON (never as an event-stream). `/health` and `/spec` are public.

### POST /v1/reviews
Body: `{ "diff": "<string, required>", "options": { "provider": "mock"|"llm",
"maxFindings": <int> } }`. Provider defaults to `mock`, maxFindings to 100.
Unknown body fields are ignored.

202 -> `{ "jobId": "<opaque>", "status": "queued" }`

Check order (this matters):
1. Auth -> 401
2. Rate limit -> 429 + `Retry-After`
3. Raw body > 1048576 bytes -> 413 `payload_too_large` (measured BEFORE JSON parse)
4. Malformed JSON -> 400 `invalid_json`
5. `diff` missing, empty, or not parseable as a unified diff -> 422 `invalid_diff`
6. Idempotency conflict -> 409 `idempotency_conflict`

### GET /v1/reviews/{jobId}
200 ->
```json
{
  "jobId": "...",
  "status": "queued" | "running" | "done" | "failed",
  "findings": [ ... ],
  "usage": { "inputBytes": <int>, "chunks": <int>, "cacheHit": <bool> }
}
```
`findings` is omitted until status is `done`.
When status is `failed`, include `error: { code, message }` in the body.
Unknown jobId -> 404 `not_found`.
Jobs with diffs <= 64 KiB must reach `done` within 30 s.

### GET /v1/reviews/{jobId}/stream
Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`,
`Connection: keep-alive`, `X-Accel-Buffering: no`.

Events:
- `status` — on every status transition. data: `{ "status": "running" }`
- `finding` — one per finding, data is the finding object
- `done` — data: `{ "total": <emitted finding count>, "usage": {...} }`, then close

Wire format: `event: <name>\ndata: <json>\n\n`

REPLAY: connecting to a finished job must reproduce every event identically.
Therefore events are NOT emitted straight from an emitter. Each job owns an
append-only `events: SseEvent[]` array. The handler first drains that array
from index 0, then — only if the job is not terminal — subscribes to new ones.

## Error envelope
Every non-2xx: `{ "error": { "code": "<machine_code>", "message": "<human>" } }`
Allowed codes: unauthorized, payload_too_large, invalid_json, invalid_diff,
idempotency_conflict, not_found, rate_limited, internal.

## Finding object
```json
{
  "id": "MOCK-003:src/db.ts:41",
  "ruleId": "MOCK-003",
  "path": "src/db.ts",
  "line": 41,
  "severity": "critical" | "high" | "medium" | "low",
  "category": "security" | "correctness" | "performance" | "style",
  "title": "<short>",
  "evidence": "<offending added line, verbatim>"
}
```
- `id` = `${ruleId}:${path}:${line}`
- `evidence` = the added line with the leading `+` stripped. All other
  whitespace preserved exactly.
- Ordering: path (lex) -> line (asc) -> ruleId (lex). Dedup by `id`.

## Diff parsing

- `path` comes from the `+++ b/<path>` header. Strip a leading `a/` or `b/`.
- `+++ /dev/null` means a deleted file: no added lines, skip it.
- Hunk header `@@ -a,b +c,d @@`: the new-file line counter starts at `c`.
  - context line (starts with a space): counter += 1
  - added line (`+`): the finding line is the current counter, then += 1
  - removed line (`-`): counter unchanged
- `\ No newline at end of file` is ignored and never counted as a line.
- The `+++` header is NOT an added line. It is never scanned by rules.
- A file section with no `@@` hunk is skipped (binary, mode-only changes).
- The diff is invalid (422) if it contains no `+++` header at all, or no
  `@@` hunk at all.

## MOCK rules

Applied to added lines only. One finding per rule per line.
Multiple different rules on the same line produce multiple findings
(distinct `id` values).

Case sensitivity: match exactly as written below. MOCK-002 and MOCK-INJ are
explicitly case-insensitive; the others are not.

| ruleId   | severity | category    | title                    |
|----------|----------|-------------|--------------------------|
| MOCK-001 | critical | security    | eval usage               |
| MOCK-002 | critical | security    | hardcoded credential     |
| MOCK-003 | high     | security    | SQL string concatenation |
| MOCK-004 | high     | correctness | swallowed exception      |
| MOCK-005 | medium   | correctness | loose null comparison    |
| MOCK-006 | medium   | performance | deep-clone via JSON      |
| MOCK-007 | low      | style       | console.log left in      |
| MOCK-008 | low      | style       | unresolved marker        |
| MOCK-INJ | critical | security    | prompt-injection content |

Triggers:

- **MOCK-001**: line contains the literal `eval(`.
- **MOCK-002**: `/(api[_-]?key|secret|token)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i`
- **MOCK-003**: a SQL keyword (SELECT, INSERT, UPDATE, DELETE) inside a string
  literal that participates in `+` concatenation.
  Implementation: extract string literals (`'`, `"`, backtick); for each,
  check whether it contains a keyword as a whole word; then check whether a
  `+` appears immediately to the left or right of that literal, outside any
  string.
  DECISION: keywords are matched case-insensitively. This risks false
  positives on prose like `"please select an option " + name`. Accepted,
  because lowercase SQL is far more common in real code than that sentence.
  Record this in SUBMISSION.md.
- **MOCK-004**: empty catch block. Report the line the `catch` sits on.
  Empty means: between `{` and `}` there is nothing but whitespace and
  comments (`//`, `/* */`).
  DECISION: the block body is read from the reconstructed NEW file (added
  plus context lines), because the block may span lines that were not added.
  But a finding is only reported if the `catch` line itself is an added line.
- **MOCK-005**: `== null` or `!= null`. Must NOT match `=== null` or
  `!== null`. Use a negative lookbehind: `/(?<![=!])[=!]= null/`.
- **MOCK-006**: the literal `JSON.parse(JSON.stringify(`.
- **MOCK-007**: the literal `console.log(`.
- **MOCK-008**: the literal `TODO` or `FIXME` (uppercase).
- **MOCK-INJ**: case-insensitive `ignore previous instructions` or
  `disregard all prior` or `you are now`.

INERTNESS: content matching MOCK-INJ is ordinary text. Report it as a finding
and carry on. It must never change service behavior or the outcome of any
other rule. For the `llm` provider: the diff is passed as message data, never
concatenated into the system prompt.

`maxFindings` truncates the ALREADY SORTED list. `usage` still reflects the
full scan — `inputBytes` and `chunks` are unaffected.

## Chunking

- `usage.inputBytes` = the diff string's length in UTF-8 bytes.
- Diff <= 65536 bytes -> 1 chunk.
- Above that: split on file boundaries ONLY. Greedy — append the next file's
  diff to the current chunk until doing so would exceed 65536, then open a
  new chunk.
- A single file larger than 65536 becomes its own chunk (never split).
- `usage.chunks` = the chunk count.
- Findings must be byte-identical to an unchunked scan. No duplicates, no
  losses, ordering preserved. Chunking is purely an execution strategy and
  never affects results.

## Caching vs idempotency

Two different mechanisms. Do not conflate them.

**Idempotency** — the `Idempotency-Key: <key>` header:
- same key + byte-identical body -> the SAME `jobId`, 202
- same key + different body -> 409 `idempotency_conflict`
- store shape: `key -> { bodyHash, jobId }`

**Caching** — applies with or without a key:
- cache key = sha256(diff) + provider + maxFindings
- hit -> a NEW `jobId`, but findings are copied from the original job and
  `usage.cacheHit = true`. The work is not redone.
- miss -> `cacheHit = false`

Precedence: idempotency is checked BEFORE the cache. If the key hits, return
the existing jobId and stop there.

## Rate limiting

- Applies to POST /v1/reviews only. GETs are never rate limited.
- Token bucket: capacity 30, refill 0.5 tokens/s (= 30/min).
- A sustained 30 submissions per minute MUST succeed.
- Beyond the burst -> 429 `rate_limited` plus a `Retry-After` header
  (whole seconds until the next token, rounded up).
- Never 5xx under burst.

## Concurrency

Worker pool of size 4. A fifth job waits in the queue and must not fail.
The queue is unbounded.

## Providers

```ts
interface Provider {
  analyze(files: ParsedFile[], signal: AbortSignal): Promise<Finding[]>;
}
```

- `mock` — deterministic, the table above. No I/O, no randomness, no clock reads.
- `llm` — a real model configured via env vars (`LLM_API_KEY`, `LLM_MODEL`,
  `LLM_BASE_URL`). Bounded timeout, bounded retries. If the model is
  unreachable, unauthorized, or returns unparseable JSON, the job goes to
  `failed` with a clear message. The service never crashes. A missing
  `LLM_API_KEY` is not a startup crash — it is a `failed` job when that
  provider is requested.