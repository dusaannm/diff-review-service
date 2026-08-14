# Submission

**Live:** https://xsolla-diff-review-aged-wind-7660.fly.dev (one machine, `fra`)

## Architecture

An HTTP layer, a pure analysis core, and a job layer between them.

`diff/`, `rules/` and `findings/` are pure — no HTTP, no clock, no I/O — so the
mock provider is deterministic by construction rather than by promise: it has
no access to a clock or a random source to be non-deterministic with.
`providers/` depends on those, `jobs/` on `providers/`, `http/` on `jobs/`;
nothing pure imports from `http/`.

Two decisions shape the rest. The **diff parser runs in the request path**,
because check #5 requires a 422 for unparseable input and that answer belongs
in the HTTP response — so `usage.inputBytes`, `chunks` and `cacheHit` are all
known before the 202, and the worker only applies rules. And each job owns an
**append-only event log**; the SSE handler snapshots it and registers its
subscription in one synchronous block, so replay, cache hits and late
subscribers all reduce to reading one array from index 0. A cache hit
materializes the same event sequence at creation, which is why a streaming
client cannot tell one from a computed job except by `usage.cacheHit`.

## How I verified it

**An assertion earns its place only if some reachable defect would turn it
red.** Truth is not the property that matters; sensitivity is. There are 296
tests and 38 black-box conformance cases, but the number is not the argument —
the argument is that the assertions were checked for sensitivity by injecting
defects and confirming they were caught. Roughly forty mutants were run across
the milestones. Four instances are worth stating, because each is a green
assertion that carried no information:

**The SSE framing claim.** The stream handler writes each event and yields, and
disables Nagle. I wrote that this prevents Node's auto-corking from coalescing
events, and asserted the terminal `done` event arrives as its own frame. It
passed — and so did the mutant that deletes the pacing entirely. So I measured
instead of arguing: a six-event replay over loopback arrives as **six chunks in
all four combinations** of pacing × `setNoDelay`. Node emits one socket chunk
per `res.write()` here, and that alone accounts for the framing. I kept both
settings on narrower grounds (a long replay must not monopolize a tick; write
batching is real behind a proxy), rewrote the comment to say what they actually
buy, and strengthened the test to `chunks === frames` — which does kill a
mutant that buffers the whole response. The test now records, in a comment,
that it cannot demonstrate the pacing is load-bearing.

**A test that exercised nothing.** A chunking test asserted that six 40 KB
sections pack into 4 chunks. They do not — two 40 KB sections exceed the 64 KiB
limit, so each takes its own chunk and the answer is 6. The tempting fix is to
change 4 to 6, which leaves a test where every section lands alone and no
packing is exercised. I changed the fixture to 30 KB sections, where two
genuinely do pack.

**The test I was asked for did not prove the requirement.** Idempotency must
hash raw request bytes, not the parsed object; the natural test submits two
JSON documents with the same fields in a different key order. That test passes
against the correct implementation — and against the wrong one, because V8
preserves key order through parse and re-serialization. The mutant that swaps
raw-byte hashing for parsed-object hashing is killed by exactly one test, and
it is the compact-versus-pretty-printed case. Both are kept: one states the
requirement, the other enforces it.

**A byte-tiling rule no fixture reached.** Every parser fixture passed on the
first run. A mutant deleting the rule that forces the first section's byte
offset to 0 changed nothing, because no fixture had a commit-message preamble.
That rule feeds `usage.chunks`; the gap would have surfaced four milestones
later as a wrong chunk count.

The same discipline caught the conformance harness lying about the service:
its first four failures were three of its own bugs, all shaped like service
defects — most sharply, it made ~40 submissions against a documented 30/minute
limit and reported the service as broken for correctly rate limiting it. It now
models the service's own token bucket, seeded from the limit `/spec` publishes.

**Limits of the method.** Mutations were applied by string substitution, and
twice the first occurrence was a copy of the regex in the rule's own doc
comment — so the mutation edited a comment, the suite passed, and a no-op
mutant read exactly like a test gap. Real mutation tools work on the AST. Any
conclusion drawn from a hand-rolled pass is only as good as the evidence that
the mutant actually applied.

## AI tool usage

Built with Claude Code across eleven reviewed milestones, test-first for the
parser and the rules.

**A suggestion I rejected — my own.** The SSE framing claim above was my
reasoning about Node's internals, stated confidently in a code comment and
backed by a passing test. I rejected it after measuring, kept the settings on
different grounds, and rewrote the comment to match what the measurement
showed. Rejecting a library recommendation would have been a preference; this
was the verification loop correcting a belief.

**The failure mode that actually cost time** is not the model inventing things.
It is the model being confidently current-as-of-training about an API that
moved. Before writing the LLM provider I read the current API reference rather
than working from memory, and four things I would have written were wrong:
`temperature` and `budget_tokens` are rejected with a 400 on current models;
assistant-turn prefill — the canonical trick for forcing JSON output, and the
one that looks most obviously correct — is *also* a 400, so structured outputs
replace it; and `stop_reason: "refusal"` must be checked before reading
`content`, because a refusal carries empty content and indexing it first raises
the wrong error. Every one of those would have been a plausible-looking bug
that failed on the first real request.

Full record of judgment calls in `docs/decisions.md`; rejected suggestions and
flagged risks in `docs/ai-log.md`.

## Inertness

The contract requires that diff content never influences control flow. That is
enforced structurally in two places rather than by filtering.

**In the parser.** A unified diff's file headers begin with `---` and `+++`;
inside a hunk, a removed line also begins with `-` and an added line with `+`.
A parser that ends a hunk at "the next line that looks like a header" lets a
client open a new file section from data it controls — inventing a path, and
therefore the `path` of every finding attributed to it. This parser bounds
every hunk by the line counts declared in its own `@@` header and never sniffs
for headers, so a `+++ b/fake.ts` inside a hunk is added content whose evidence
is `++ b/fake.ts` — reportable, and structurally incapable of creating a file
section.

**In the LLM provider.** The system prompt is a constant; the diff travels as
message data in a delimited block. Every returned finding must match a real
added line — `path` present in the parse, `line` an added line of it, `evidence`
equal to that line — and failures are dropped, never repaired, because silently
correcting a mismatched `evidence` would launder a hallucination into a
plausible result. `id` is recomputed server-side. There is a test where the
model complies with an injected instruction and reports a finding for
`/etc/shadow`; validation drops it and nothing reaches the client.

## Required note: MOCK-003 case sensitivity

MOCK-003 matches SQL keywords case-insensitively, as the contract specifies.
This means prose of the form `"please select an option " + name` is reported as
SQL string concatenation. Accepted because lowercase SQL is far more common in
real code than that sentence, but it is a genuine false-positive class, and it
is pinned by a test that names it as one.

## Deployment verification

The conformance harness was run against three targets and the results compared
pairwise: the Node 26 host, the Node 22 container, and the Fly deployment.
**All three are identical — 38 passed, 0 failed, 1 inconclusive** (the
full-burst rate-limit case, which the preceding burst case necessarily drains).

That closes the one environment risk flagged in the first milestone. Development
happened on Node 26 and the container runs Node 22.23.2; a `--compare` of the
two runs reports no differing case. The container-versus-Fly comparison is the
one that would expose a deployment problem, and the cases most able to reveal
one all held through Fly's proxy over TLS: `replay is byte-identical across
repeated reads` and `connecting at submit yields the same bytes as replaying
later` both passed, so nothing between the process and the client is buffering
or re-framing the event stream, and the `text/event-stream` plus
`x-accel-buffering: no` headers survive intact.

`/spec` was cross-checked against the contract's literals on the deployment
itself, because configuration there comes from `fly secrets` and `[env]` rather
than a shell — an env-var typo would make `/spec` honestly report a wrong limit.
All six values match.

Both provider paths were exercised against the live service. The `llm` provider
returns validated findings from the real API. Removing `LLM_API_KEY` with
`fly secrets unset` and resubmitting produces a `failed` job reading
`LLM_API_KEY is not configured on this deployment.` while `/health` keeps
serving and the `mock` provider is unaffected; its event stream terminates with
`status(failed)` and no `done` event. Restoring the secret restores the path.

## Known limitations

- **Jobs are never evicted.** Memory grows with uptime. Deliberate: a jobId must
  never flip from 200 back to 404. A TTL or an LRU would trade one wrong
  behaviour for another; a real deployment wants persistence, not eviction.
- **Single machine by design.** The job store, rate-limit bucket and idempotency
  store are per-process, so a second instance would answer 404 for a jobId its
  neighbour owns and double the effective rate limit. `fly.toml` pins one
  machine; horizontal scaling needs shared state.
- **Contract-literal false positives besides MOCK-003.** `== nullish` matches
  MOCK-005 (the specified regex has no trailing boundary), `secretToken` matches
  MOCK-002, and `TODOS` matches MOCK-008. Each is implemented as written and
  pinned by a test, so the behaviour is a choice rather than an accident.
- **Server-side LLM fallbacks are deliberately unwired.** A safety refusal
  becomes a clean `failed` job, which is what the contract asks for. Gating a
  beta parameter on a string comparison against `LLM_BASE_URL` would create a
  failure mode that appears in exactly one deployment configuration; the helper
  is kept and the reasoning recorded.
- **`Content-Type: text/plain` reports `invalid_json`, not 415**, because 415 is
  not in the contract's closed set of error codes.
