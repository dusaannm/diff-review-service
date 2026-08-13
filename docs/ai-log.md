# AI log

Material for the submission writeup: things the AI proposed that were rejected,
and things it flagged as risky. Kept honest — including the cases where the
reviewer caught a real defect in the AI's design.

---

## Rejected proposals

### AI-R1. Rate limiting as a `preHandler` hook — rejected (M1 plan)
**Proposed:** put the token bucket in a `preHandler`, alongside the route logic.
**Rejected by reviewer**, with the reason: Fastify parses the body at the
`parsing` stage, which runs *between* `onRequest` and `preHandler`. The proposal
would have produced the order 401 → 413/400 → 429, contradicting the contract,
where rate limiting is step 2 and sits ahead of payload size and JSON parsing.
**Outcome:** the limiter is an `onRequest` hook registered immediately after
auth, and `tests/http/checkOrder.test.ts` asserts that an oversized, malformed
body sent past the burst returns 429 — not 413, not 400. This was a genuine
design bug caught in review, not a preference.

### AI-R2. A semaphore alone as the "worker pool" — rejected (M1 plan)
**Proposed:** `Semaphore(4)` around the analysis call.
**Rejected by reviewer:** mock analysis is synchronous CPU work, so a semaphore
around it yields no real concurrency, and a job could pass
queued → running → done inside a single tick. `running` would never be
observable, making M5's "connect at submit vs. connect after completion" test
vacuous — it would pass without proving anything.
**Outcome:** the lifecycle loop yields to the event loop between chunks, and at
least once for single-chunk jobs.

### AI-R3. No `status: queued` SSE event — rejected (M1 plan)
**Proposed:** creation is not a transition, and the contract's only example is
`{"status":"running"}`, so start the log at `running`.
**Rejected by reviewer:** "at least on status transitions" permits extra events,
and identical event sequences for computed and cache-hit jobs is worth more than
literalism.
**Outcome:** a `status` event is logged for every state entered, `queued`
included.

### AI-R4. Returning the job's real status on an idempotent replay — rejected (M1 plan)
**Proposed as the honest option:** a replay of a finished job should report
`done`, not `queued`.
**Rejected by reviewer** in favour of literal conformance with the documented
202 body. **Outcome:** the 202 always says `queued`; real status comes from GET.

### AI-R5. "Re-derive evidence" for LLM findings — replaced with something stricter (M1 plan)
**Proposed:** overwrite a model-supplied `evidence` with our own parsed line, i.e.
repair the finding.
**Reviewer went further:** validate and **drop**, never repair — a mismatched
`evidence` means the finding is untrustworthy in the first place, so silently
correcting it launders a hallucination into a plausible result.
**Outcome:** V1 in `decisions.md`.

### AI-R6. In-flight coalescing of duplicate diffs — self-rejected (M1 plan)
Considered making a second identical submission attach to the first job's work.
Rejected: it would make `usage.cacheHit` depend on arrival timing, and the
contract describes a result cache, not a work queue deduplicator.

---

### AI-R7. A first-run-green parser test suite — self-caught as insufficient (M2)
All 71 fixture assertions passed on the parser's first run. Rather than take
that as success, I ran a manual mutation pass: nine deliberate defects injected
into `parse.ts` one at a time, checking each was caught.

Eight were killed. **One survived**: removing the rule that forces the first
section's `byteStart` to 0 changed nothing, because no fixture had a preamble
before its first file section — so "sections tile the whole input" was never
actually exercised. Added `format-patch-preamble.diff`, after which the mutant
is killed. That decision (P8) directly determines `usage.chunks` in M6, so the
gap would have surfaced there as a wrong chunk count rather than as a parser
bug.

Mutants killed: removed lines advancing the counter; added lines not advancing
it; context lines not advancing it; unbounded hunks; `newStart` ignored;
`/dev/null` treated as analyzable; `\r` stripped from line text; the
no-newline marker counted as a line; sections not tiling from 0 (after the fix).

### AI-R8. Two of my own test expectations were wrong (M3)
Worth recording because both were caught by running the tests, not by reading
them.

1. **MOCK-006**: I wrote a negative case asserting
   `JSON.parse(JSON.stringify (x))` *matches*. It does not — the space breaks
   the literal — and the expectation was simply wrong.
2. **MOCK-005**: I asserted `if (a! == null)` must not match, filed under
   "strict comparisons". It *should* match: `a!` is TypeScript's non-null
   assertion followed by a **loose** `==`. The lookbehind exists to exclude a
   `!` that is part of `!==`, not one that ends the previous token. The
   implementation was right and my test was wrong; the test now asserts the
   true positive with the reasoning written out.

### AI-R9. Mutation testing found two unkillable lines — handled differently (M3)
Carrying the M2 habit forward, one mutant per rule. Six died immediately. Two
survived for the same underlying reason — the code was unreachable — and the
two were resolved differently on purpose:

- **MOCK-004, `if (depth > 1) significant += 1`** — deleted. A nested block that
  opens must also close inside the window, and the closing-brace branch already
  counts it; if it never closes the block is unclosed and reported as such.
  Pure redundancy implementing nothing the contract states separately, so it
  went, and a replacement mutant on the surviving branch dies.
- **MOCK-003, the "outside any string" mask** — kept, with the reasoning in a
  comment. Scanning outward from a literal's boundary, the first
  non-whitespace character can only be inside another string if it is that
  string's own quote, which is never `+`. So no test can kill it. But it
  implements a clause the contract states explicitly, and a future lexer change
  could make it reachable. Keeping provably-dead code is a real cost; deleting
  a stated requirement is a bigger one.

Two further "survivors" turned out to be broken mutants rather than test gaps:
`String.replace` with a string pattern replaces the first occurrence, and the
first occurrence of the regex was in the rule's own doc comment, so the mutation
never touched the code. Re-targeting the code line killed both. Worth
remembering — a mutation that silently no-ops reads exactly like a passing test
suite that is asleep.

### AI-R10. The M4 event-ordering constraint came from review, not from me (M4)
The reviewer specified before implementation that the event log must be
complete before the status transition, and why: a stream client that drains the
log and then checks terminality can end its response early and miss the
`done` event, making replay differ from live. I had the append-only log and
the drain-then-subscribe handler in the plan, but not the ordering rule that
makes them safe together. Built in from the start rather than found later, with
mutation coverage on both terminal paths.

One mutant survived the first pass: reordering the non-terminal
queued -> running transition changed nothing observable, because a reader that
sees a non-terminal job subscribes anyway. Benign, but the invariant is easier
to verify when it is uniform, so a test now pins that transition too.

### AI-R11. My framing claim was wrong, and a mutant caught it (M5)
I wrote that pacing the writes prevents Node's auto-corking from coalescing
events, and asserted the `done` event arrives as its own frame. The assertion
passed — but the mutant that removes the pacing entirely ALSO passed, so the
test proved nothing about the mechanism.

Rather than write it up either way, I measured: a six-event replay over
loopback arrives as six chunks with pacing on or off, and with `setNoDelay` on
or off. Node emits one socket chunk per `res.write()` here, and that alone
accounts for the framing.

Outcome: the comment in the code now states what the pacing actually buys
(event-loop fairness on long replays, and defence once a proxy is in the path),
the test asserts the stronger `chunks === frames` and explicitly records that
it cannot distinguish the pacing, and a mutant that buffers the whole response
into a single write is killed by it. The behaviour did not change; the claim
about it did.

### AI-R12. The reordered-keys test does not prove raw-byte hashing (M7)
The requirement was that idempotency hashes the raw request bytes rather than
the parsed object, with a test submitting two JSON documents carrying the same
fields in a different key order and expecting 409.

That test passes against the correct implementation — and it also passes
against the wrong one. V8 preserves key insertion order through `JSON.parse`
followed by `JSON.stringify`, so hashing the *parsed* body still produces
different hashes for the two documents and still returns 409.

The mutant that swaps raw-byte hashing for parsed-object hashing is killed by
exactly one test: the one comparing compact JSON against pretty-printed JSON,
which parse-and-re-serialize collapses to the same string. Both tests are
kept — the key-order case states the requirement as specified, the whitespace
case is what enforces it.

### AI-R13. I read the API reference instead of writing from memory (M9)
Before writing the llm provider I loaded the `claude-api` skill rather than
working from recall, and four of its points contradicted what I would otherwise
have written: `temperature` and `budget_tokens` are rejected with a 400 on
current models; assistant-turn prefill — the classic way to force JSON — is
also a 400, so `output_config.format` is the replacement; and `stop_reason:
"refusal"` must be checked before reading `content`, because a refusal carries
empty or partial content and indexing it first raises the wrong error. Each of
those would have been a plausible-looking bug written confidently.

### AI-R14. The timeout guard reported the wrong cause (M9)
The first implementation aborted the provider and then rejected with the
timeout error. Because `controller.abort()` runs the provider's abort listener
synchronously, the provider's generic "aborted" rejection won the race and the
job reported that instead of "exceeded its 40ms budget". Behaviour was correct
— the job failed, the log terminated — but the message named the mechanism
rather than the cause. Caught by asserting on the message rather than on the
status.

### AI-R15. The conformance harness produced three false failures before it produced a true one (M10)
Every failure in the harness's first runs was the harness's own fault, and each
one looked exactly like a service defect:

1. **It tripped the limiter it was testing.** The suite makes ~40 submissions in
   a few hundred milliseconds against a documented limit of 30/minute, so
   idempotency and rate-limit cases failed with `expected 202, got 429`. The
   service was correct. Fixed by giving the client a model of the service's own
   token bucket, seeded from the `rateLimitPerMinute` that `/spec` publishes,
   with the rate-limit suite explicitly opting out. It self-corrects on an
   unexpected 429 (reset to empty, wait the server's `Retry-After`), which is
   also what makes the harness re-runnable inside the same minute.
2. **It reused fixtures across runs.** `cacheHit: false` was asserted on a diff
   the service had already reviewed in an earlier run — a correct cache
   reported as a defect. Fixed with a per-run marker line; then the same bug
   reappeared *within* one run, because two suites both derived from
   `unique(CLEAN_DIFF)` and produced identical strings, so the second warmed
   the first's entry. The marker now carries a suite label.
3. **A mechanical rename produced a contract-shaped failure.** Renaming
   `unique` to `uniqueDiff` missed one occurrence inside an object literal, so
   `JSON.stringify({ diff: unique })` serialized a *function* — dropping the key
   entirely — and the service correctly answered `422 invalid_diff`. The
   failure message was indistinguishable from a genuine parser bug.

The pattern is worth naming: a conformance harness's failures are only evidence
about the service once the harness itself is known good, and all three of these
were only diagnosable by reading what the harness actually sent rather than
trusting the assertion text.

---

## Risks flagged

### AI-F1. MOCK-003 case-insensitive keywords will produce false positives
Contract-mandated, and the contract itself requires this be recorded. Prose like
`"please select an option " + name` will be reported as SQL concatenation.
Accepted because lowercase SQL is far more common in real code than that
sentence. **Must appear in SUBMISSION.md.**

### AI-F2. `usage.chunks` counts raw file sections, not analyzable files
A diff containing only a deleted file still reports `chunks: 1`. Chosen so that
`chunks` partitions the same input `inputBytes` measures. Findings are identical
either way, but a grader reading "chunks" as "files analyzed" would disagree
with the number.

### AI-F3. `\r` is preserved in `evidence` for CRLF diffs
Required by "all other whitespace preserved exactly", but it means `evidence`
strings from a CRLF file carry a trailing carriage return that is invisible in a
terminal and will show up in a JSON diff of expected output.

### AI-F4. MOCK-008 matches substrings
`TODOS`, `MASTODON` and `FIXMEs` all trigger MOCK-008, because the contract says
"the literal `TODO`" with no word-boundary qualifier, consistently with the other
literal rules. Low severity, low category — the blast radius is small.

### AI-F9. MOCK-005 flags `== nullish` and MOCK-002 flags `secretToken`
Both follow from the regexes the contract specifies verbatim. MOCK-005 has no
boundary after `null`, so any identifier beginning `null` is caught; MOCK-002
matches a key name appearing inside a longer identifier. Implemented as
written rather than tightened, and pinned by tests so the behaviour is a
choice rather than an accident.

### AI-F10. MOCK-004 matches a commented-out catch
The rule finds `catch` textually, so `// } catch (e) {}` in a comment is
reported. Consistent with every other rule (all of which match inside
comments), but it is a false positive class worth naming.

### AI-F5. Unbounded job retention
Jobs are never evicted, so a long-lived process accumulates every diff and every
finding list it has ever seen. Deliberate (H10: a jobId must never flip from 200
to 404), and acceptable for a single-machine take-home, but it is a memory leak
by any other name. Belongs in SUBMISSION.md's limitations.

### AI-F6. Node 22 in production, Node 26 locally — RESOLVED (M11)
The gap did not bite. The image builds and runs on `node:22-alpine` (v22.23.2)
and the full 38-case conformance suite produces results **identical** to the
Node 26 host, verified with `--compare`. Recorded as closed rather than
deleted, because the risk was real until it was measured.

Original entry:
`npm test` and `npm run check` pass on the developer's Node 26; the Docker image
pins 22. No version-specific API is used and `engines` is pinned, but the
mismatch means a local green run is not by itself proof the deployed runtime is
green. The M10 conformance harness runs against the deployed URL specifically to
close this gap.

### AI-F7. 415 is remapped to `invalid_json`
A request with `Content-Type: text/plain` gets `400 invalid_json` rather than
415. Forced by the closed error-code list, but it does mean the service reports
a content-type problem as a syntax problem.

### AI-F8. Fastify's body limit is set one byte above ours
So that our own measurement always fires first and produces our envelope. A body
two or more bytes past the limit is rejected by Fastify instead, and is remapped
to the same `payload_too_large` envelope by the error handler. Two code paths,
one observable behaviour — tested, but worth knowing it is two paths.
