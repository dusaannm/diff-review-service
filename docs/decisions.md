# Decisions

Every judgment call made where the contract is silent, with the reasoning.
The contract itself is never re-litigated here — where it speaks, it wins.

Status key: **[agreed]** decided with the reviewer, **[proposed]** my call,
open to reversal.

---

## Architecture

### A1. The diff parser runs in the request path, not in the worker [agreed]
Check #5 of the POST order requires a 422 when the diff is not parseable as a
unified diff. That answer must be in the HTTP response, so parsing is
synchronous work during POST. The worker therefore applies rules; it does not
parse. Consequence: `usage.inputBytes`, `usage.chunks` and `usage.cacheHit` are
all known before the 202 is written, and a job record is complete from birth.

### A2. `usage` is present and correct from `queued` onward [agreed]
The GET response omits `findings` until `done` but says nothing about omitting
`usage`. Given A1 all three fields are already known, so they are reported
truthfully at every status rather than zero-filled.

### A3. Purity boundary [proposed]
`diff/`, `rules/`, `findings/` never import HTTP, jobs, clock or I/O.
`providers/` depends on those; `jobs/` on `providers/`; `http/` on `jobs/`.
This is what makes the mock provider trivially deterministic — it has no access
to a clock or a random source to be non-deterministic with.

---

## HTTP contract

### H1. Rate limiting is an `onRequest` hook registered after auth [agreed]
Reviewer amendment. Fastify parses the body at the `parsing` lifecycle stage,
which sits between `onRequest` and `preHandler`. A `preHandler` limiter would
let an oversized or malformed body answer 413/400 before the limiter ran,
inverting the contract's check order (rate limit is step 2, ahead of payload
size and JSON parse). Asserted by
`tests/http/checkOrder.test.ts` → "rate limits before it measures the payload".

### H2. A token is consumed as soon as auth passes [proposed]
Follows from the check order: the limiter is step 2 and runs before we know
whether the body is valid. A flood of oversized or malformed bodies is
therefore still rate limited, which is the useful behaviour.

### H3. Payload size is measured on raw bytes, in our own parser [proposed]
Fastify's `bodyLimit` produces its own error shape and its own boundary
semantics. We register a single content-type parser that measures
`Buffer.length` first and rejects `> maxPayloadBytes`; Fastify's own limit is
set to `maxPayloadBytes + 1` purely as a memory guard for absurd uploads. Both
paths surface the same `payload_too_large` envelope. A body of exactly
1048576 bytes passes, because the contract says `>`.

### H4. Non-JSON content types fail as `invalid_json`, not 415 [proposed]
415 is not in the contract's error vocabulary, and every non-2xx must carry an
allowed code. A single `'*'` content-type parser means a `text/plain` or
missing content type takes the same path and fails as unparseable JSON. An
empty body is also `invalid_json`.

### H5. Unusable option values fall back to defaults [agreed]
No error code fits a bad `options.provider` or `options.maxFindings`, and the
contract says unknown body fields are ignored. So an unrecognised provider
becomes `mock`, and a `maxFindings` that is not a non-negative integer becomes
100. `maxFindings: 0` is honoured literally: emit nothing, `usage` still
reflects the full scan.

### H6. The 202 body always says `"status": "queued"` [agreed]
Including on an idempotent replay of a job that is already running or done. The
202 body is treated as a fixed documented shape, not a live status read; real
status comes from `GET /v1/reviews/{jobId}`.

### H7. SSE for an unknown job is a plain JSON 404 [agreed]
The contract states 401 is never an event-stream; the same principle applies to
404. The stream begins only once the job is known to exist.

### H8. Auth [proposed]
`AUTH_TOKEN` env var, comma-separated for multiple tokens, compared in constant
time over SHA-256 digests so length is not leaked and unequal lengths do not
throw. Bearer scheme matched case-insensitively. **Missing `AUTH_TOKEN` is a
startup failure** — booting with a guessable default would be worse than not
booting. (Contrast with `LLM_API_KEY`, where the contract explicitly requires
the opposite.)

### H9. Rate-limit buckets are scoped per bearer token [proposed]
Equivalent to a global bucket while there is one shared token. Per-IP was
rejected: behind Fly's proxy client IPs are unreliable, and one client's burst
would deny another's.

### H10. Jobs are retained for the process lifetime [proposed]
No TTL, no LRU, so a jobId never flips from 200 back to 404. In-memory only, so
the growth is bounded by uptime; noted as a known limit in SUBMISSION.md.

---

## SSE

### S1. A `status` event is logged for every state entered, including `queued` [agreed]
Initially I proposed the opposite ("creation is not a transition", and the
contract's only example event data is `{"status":"running"}`). Reversed by the
reviewer: "on every status transition" permits extra events, and having the
event sequence be identical for a computed job and a cache-hit job is worth
more than literalism.

### S2. A failed job's terminal event is `status`, never `done` [agreed]
Data is `{"status":"failed","error":{code,message}}`, then close. `done` is
defined as `{total, usage}` and signals successful completion; emitting it on
failure would misreport. No new event name is invented — `failed` is a
transition and `status` already covers transitions.

### S3. A cache hit materializes the full event log at creation [agreed]
Synthesized to be identical to the original job's log except
`usage.cacheHit: true`: `status(queued)`, `status(running)`, one `finding` per
finding in canonical order, then `done`. The stream handler cannot distinguish
a cache-hit job from a computed one; it drains the same array. This is why the
event log is a data structure rather than a live emitter — replay, cache hits
and late subscribers all reduce to reading one array from index 0.

### S5. Capture is synchronous; writing is paced [proposed]
The stream handler snapshots the backlog AND registers its subscription in one
uninterrupted synchronous block, then writes from that queue with an
event-loop turn between events. The separation is what lets both properties
hold at once — an await placed between the snapshot and the subscription would
be a window in which an appended event is lost, which is the exact race the
drain-then-subscribe design exists to prevent.

### S6. Write pacing and `setNoDelay` are kept, but not for the reason assumed [proposed]
Measured on loopback across all four combinations of pacing and Nagle: a
six-event replay arrives as six socket chunks every time, because Node's HTTP
layer emits one chunk per `res.write()`. Neither setting is what produces
per-event framing locally. Both are kept for reasons that do hold — a long
replay must not monopolize a tick, and write batching is real once a proxy sits
in front of the service — but the framing test cannot demonstrate that, and the
test says so.

### S7. No SSE connection timeout — deferred to M9 [agreed]
The stream handler holds a connection open for a queued or running job with no
deadline. That is unreachable today: `runJob` always terminates, so every log
reaches a terminal event and every stream ends.

Adding a guard now would mean choosing a duration with no basis in the
contract. The case becomes reachable only when a provider can hang — which is
the LLM provider — so the guard belongs in M9, derived from the provider
timeout that has to exist there anyway, rather than as a free-floating SSE
timeout invented ahead of the failure mode it protects against.

### S4. No heartbeat / comment frames [proposed]
Jobs finish well inside the 30 s budget, and comment lines would only risk
confusing a strict raw-text reader. `X-Accel-Buffering: no` covers proxy
buffering.

---

## Execution model

### E1. The lifecycle loop yields to the event loop between chunks [agreed]
Reviewer amendment. Mock analysis is synchronous CPU work, so a semaphore
around it produces no real concurrency and `running` may never be observable —
a job could go queued → running → done inside a single tick, making the
"connect at submit vs. connect after completion" SSE test vacuous. The loop
yields between chunks and at least once for single-chunk jobs, which makes the
pool real and both SSE paths distinguishable.

### E4. The event log leads; the status follows [agreed]
Every event belonging to a state is appended BEFORE the job enters the next
state: all finding events, then `done`, THEN `status = 'done'`; and on the
failure path the terminal `status(failed)` event, THEN `status = 'failed'`.

A reader decides whether to hold its connection open by asking whether the job
is terminal. If the status flipped first, a reader could drain the log, observe
a terminal job, close the response, and never receive `done` — so a live
stream would silently differ from a replayed one, which is exactly what the
replay guarantee forbids.

The invariant is applied to non-terminal transitions too, where it does not
strictly matter. Uniformity is what makes it checkable by reading the code
instead of by reasoning about which transitions happen to be terminal, and a
mutation that reorders the `running` transition is caught by a test.

### E5. `total` counts emitted events; `usage` describes the full scan [agreed]
In the `done` payload, `total` is the number of finding events actually
emitted — the truncated count when `maxFindings` bites — while `usage` in the
same payload reflects the whole scan and is unaffected by truncation.

### E6. There is no `status: done` event [proposed]
The success path terminates with the `done` event, which already carries the
terminal signal plus `total` and `usage`. The failure path terminates with
`status(failed)` (S2). So every job's log ends with exactly one terminator, and
which one it is says how the job ended.

### E2. Duplicate in-flight diffs both run [proposed]
The cache is populated on `done`, so two byte-identical submissions arriving
together both do the work. In-flight coalescing was considered and rejected: it
would make `cacheHit` depend on arrival timing, and the contract describes a
result cache. Failed jobs are never cached.

### E7. The cache key excludes the idempotency key [agreed]
`sha256(diff) + provider + maxFindings`, and nothing else. The two mechanisms
are independent: idempotency is about one client retrying one request, caching
is about work already done for anyone. Folding the retry key into the cache key
would make a repeat submission miss the cache purely because it carried a
different key.

### E8. Body hashing is over raw request bytes [agreed]
The contract says byte-identical body, so the comparison is over what the
client actually sent, retained by the content-type parser before validation.
Two JSON documents with the same fields in a different key order, or the same
document pretty-printed, are different bodies and conflict.

### E9. The full canonical finding list is cached; truncation is per job [proposed]
`maxFindings` is part of the cache key as the contract requires, which makes
the stored value's truncation redundant — so the untruncated list is stored and
truncated on read. The stored entry then never depends on how it was first
requested.

### E3. Idempotency keys are global, not per-token [proposed]
The contract gives the store shape as a flat `key -> { bodyHash, jobId }`.
Harmless while auth is a single shared token; worth revisiting if the service
ever became multi-tenant.

---

## Parser and rules
*(P1–P4 and R1–R6 were agreed during planning; P5–P9 were settled while
implementing M2)*

- **P1** A file section starts at a `diff --git ` line, or at a `--- ` line when
  not inside a hunk. Bytes before the first section attach to the first chunk.
- **P2** `usage.chunks` partitions the raw input, counting all file sections
  including skipped ones (deleted files, hunkless sections). Minimum 1 for any
  diff that passes validation. Findings are unaffected either way.
- **P3** A `+++ b/path\t<timestamp>` header (POSIX diff, not git) is truncated at
  the first tab.
- **P4** CRLF: split on `\n` and do **not** strip a trailing `\r`, because
  `evidence` must preserve whitespace exactly. The one place "verbatim" and
  "tidy" conflict; verbatim wins.
- **R1** MOCK-003 scans `ParsedLine.text` — the diff's own leading `+` marker is
  stripped *before* the concatenation scan. Otherwise every added line starting
  with a string literal would appear to have a `+` immediately to its left.
- **R2** MOCK-003 skips whitespace when looking for the adjacent `+`; literal
  adjacency would miss `"select * from t" + name`, the canonical case.
- **R3** MOCK-003 matches keywords as whole words, case-insensitively — required
  by the contract, which also requires the false-positive risk be noted in
  SUBMISSION.md. `${...}` interpolation is not concatenation; a `+` is required.
- **R4** MOCK-004 reports nothing when the catch block's closing `}` is not
  visible in the reconstructed hunk window. Never invent a finding from data we
  cannot see.
- **R5** MOCK-004 counts `catch { }` without a binding (ES2019 optional catch
  binding). The contract says "empty catch block", not "empty `catch (e)`".
- **R7** MOCK-005 uses the contract regex verbatim, which has no boundary after
  `null`, so `== nullish` matches. A contract-literal false positive, kept as
  written. `a! == null` (TypeScript non-null assertion, then loose `==`) is a
  TRUE positive — the lookbehind only excludes a `!` that is part of the
  operator itself.
- **R8** MOCK-004 finds `catch` textually, so a commented-out or stringified
  `catch` can be reported. Consistent with the other rules, which all match
  inside comments; tightening one rule and not the rest would be worse.
- **R9** MOCK-004 treats a body holding only a nested block (`catch (e) { {} }`)
  as non-empty: the contract says "nothing but whitespace and comments", and a
  block is neither.
- **R10** MOCK-003 treats an unterminated string literal as running to the end
  of the line, so one line of a multi-line template literal is still a literal.
- **R6** MOCK-008 matches `TODO`/`FIXME` as plain substrings, no word boundary,
  as literally specified. `TODOS` therefore matches.

### P5. Hunks are bounded by their declared line counts [proposed]
This is the parser's central defence, and the reason diff content cannot drive
control flow. The next file's `--- a/next.ts` header begins with `-` and its
`+++ b/next.ts` header with `+`, so a parser that ended a hunk on "the next
line that looks like a header" could either swallow a real header as content or
— far worse — treat *added content* as a header and open a new file section
from data the client controls. Consuming exactly `oldCount`/`newCount` lines
makes that structurally impossible. A hunk that runs out of input, or hits a
line with no valid marker, ends early rather than consuming further.
Pinned by `tests/unit/diffParser.test.ts` → "treats header-shaped and
injection-shaped added lines as inert text".

### P6. `@@ -a +c @@` without counts means a count of 1 [proposed]
Standard unified-diff shorthand. Trailing text after the closing `@@` (git's
section heading, e.g. `@@ -20,2 +21,3 @@ export function trailing()`) is ignored:
the header is matched by prefix, not anchored at the end.

### P7. A bare empty line inside a hunk counts as an empty context line [agreed]
Git writes a single space for an empty context line, but producers that strip
trailing whitespace emit a zero-length line instead. Treating it as context
keeps line numbering correct for such diffs. Whitespace-stripped diffs are a
realistic input; rejecting them buys nothing, and the lenient reading only
bites on input that is already malformed. A truly empty final element
produced by the diff's own trailing newline is dropped before parsing and is
never a line.

### P8. Sections tile `[0, inputBytes)` exactly [proposed]
The first section's `byteStart` is forced to 0 so that a `git format-patch`
preamble (`From …`, `Subject: …`, commit message) belongs to the first chunk
rather than to no chunk at all. Every byte of the payload is therefore inside
exactly one section, which is what makes `usage.chunks` a true partition of
`usage.inputBytes`. Pinned by the tiling invariant test, which runs against
every valid fixture.

### P9. A trailing `\r` is stripped from header paths but never from line text [agreed]
**The rule that makes the asymmetry principled rather than accidental: a CR
before a path terminator is a line-ending artifact; a CR inside line text is
file content; and `evidence` is verbatim.**

In `+++ b/x.ts\r`, the carriage return is a line-ending artifact of the diff,
not part of the filename. In `+const x = 1;\r`, it is part of the file's own
content and P4 requires it be preserved.

---

## Providers

### V1. Zero trust in LLM output [agreed]
Model output is validated exactly like client input. Every returned finding must
pass: `severity` in the enum, `category` in the enum, `path` present in the
parsed diff, `line` an added line of that file, `evidence` equal to the added
line at that path/line. Failures are **dropped, not repaired**. `id` is
recomputed server-side as `${ruleId}:${path}:${line}` and never taken from the
model. Survivors go through the same sort → dedupe → `maxFindings` pipeline as
mock. This is also the injection defense: a diff that talks the model into
inventing a finding for a file outside the diff produces nothing.

### V4. Anthropic SDK, `claude-opus-5`, structured outputs [proposed]
The official `@anthropic-ai/sdk` rather than hand-rolled HTTP, because it owns
transport timeouts and retry-on-429/5xx. Current-model constraints that shape
the request, all verified against the API reference rather than recalled:
no `temperature`/`top_p`/`top_k` and no `budget_tokens` (both 400), no
assistant-turn prefill (400) — so JSON is constrained with
`output_config.format` instead — and `stop_reason: "refusal"` is checked before
reading `content`, since a refusal carries empty or partial content.

### V5. The job owns the timeout; the stream does not [agreed]
A hung provider fails the JOB, which terminates the event log, which ends every
attached stream and every later one. A timeout on the stream handler would end
one reader's connection while the job stayed running forever, so the next
connection would hang identically. The budget is derived from the provider's
own timeout and retry count (`timeout x (retries + 1) + slack`) rather than
chosen independently, so the provider's own timeout normally fires first and
the job guard is the backstop. Deferred here from S7 rather than invented
earlier, because before M9 nothing could hang.

### V6. The deadline rejects before it aborts [proposed]
`controller.abort()` runs the provider's abort listener synchronously, so
aborting first lets the provider's generic "aborted" rejection win the race and
the job reports that instead of the timeout that caused it. Found by a test
asserting the message, not by reading the code.

### V2. LLM ruleIds are namespaced `LLM-<SLUG>` and validated [proposed]
Keeps `id` well-formed and sortable under the same ordering rule.

### V3. Every LLM failure mode maps to a failed job with code `internal` [proposed]
Unreachable, unauthorized, timeout, and unparseable-after-retries all end the
same way. `internal` is the only allowed code that fits; the message carries the
detail. A missing `LLM_API_KEY` is a failed job, never a startup crash, exactly
as the contract requires.

---

## Conformance harness

### C1. The harness paces itself against the published rate limit [proposed]
It models the service's token bucket client-side, seeded from
`/spec`'s `rateLimitPerMinute`, and waits rather than submitting into a drained
bucket. Without it the harness trips the limiter it exists to verify and
reports the service as broken. The rate-limit suite opts out explicitly, since
tripping the limiter is its job.

### C2. Preflight aborts before any assertion runs [agreed]
`/health`, `/spec`, and an authenticated probe are checked first, each with its
own message: unreachable host, 502/503/504 (starting or no healthy backend),
non-JSON `/health` (not this service), a `specVersion` mismatch (a different
version of the contract), and a rejected token. Exit code 2 distinguishes
"could not evaluate" from exit 1, "evaluated and failed". Without it, one
environment problem produces a wall of unrelated-looking assertion failures.

### C3. Inconclusive is a third outcome, not a failure [agreed]
A re-run inside the same minute starts with a bucket the preceding burst case
drained, which makes the full-burst assertion meaningless rather than false.
It is reported as inconclusive with the reason, and `--wait-for-refill` spends
~60s to decide it.

### C4. Fixtures are unique per run and per suite [proposed]
The service caches by diff hash, correctly, so a reused fixture is a legitimate
cache hit on the next run. Every diff carries a run id and a suite label.

## Deployment

### D1. `min_machines_running = 1`, auto-stop disabled [agreed]
Reviewer amendment. A cold start on the first probe would blow the 30 s latency
budget for a ≤64 KiB diff.

### D3. Single machine, on purpose [proposed]
`min_machines_running = 1` with `auto_stop_machines = "off"`. The job store,
rate-limit bucket and idempotency store are all per-process, so a second
machine would answer 404 for a jobId its neighbour owns and double the
effective rate limit. The cold-start argument (a 30s budget the first request
after an idle period would blow) and the shared-state argument point the same
way. Horizontal scaling needs shared state, not more machines.

### D4. Secrets only via `fly secrets set` [agreed]
`AUTH_TOKEN` and `LLM_API_KEY` never appear in `fly.toml`, which is committed.
`[env]` there carries only `PORT` and `HOST`.

### D2. Node 22 in Docker, developed on Node 26 [proposed — CONFIRMED SAFE in M11]
`engines` is pinned and no version-specific API is used. Flagged so a
local-only pass cannot hide a production failure.

### D3. Source imports use explicit `.ts` specifiers [proposed]
So `node src/server.ts` runs directly under Node's type stripping with no dev
transpiler, while `tsc` rewrites them to `.js` for the production build
(`rewriteRelativeImportExtensions`).
