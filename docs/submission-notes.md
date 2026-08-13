# SUBMISSION.md — draft notes

Raw material for the writeup produced in M11. Points here are ones worth making
explicitly to a reviewer, as opposed to the exhaustive record in
`decisions.md` and `ai-log.md`.

---

## Inertness is enforced at the parser level, not by sanitizing

The contract requires that diff content never influences control flow. The
usual reading of that is "don't let injection text change what the LLM does".
There is a lower-level version of the same requirement that is easy to miss,
and the parser is where it is won or lost.

A unified diff's file headers begin with `---` and `+++`. Inside a hunk, a
**removed** line also begins with `-` and an **added** line with `+`. So these
two inputs are byte-identical in their middle rows:

```
--- a/real.ts          <- a file header
+++ b/real.ts          <- a file header
@@ -1,1 +1,3 @@
 const real = 1;
+--- a/fake.ts         <- ADDED CONTENT that looks like a file header
+++ b/fake.ts          <- ADDED CONTENT that looks like a file header
```

A parser that ends a hunk when it sees "the next line that looks like a header"
lets a client open a new file section from data it controls — inventing a path,
and therefore inventing the `path` field of every finding attributed to it. That
is a control-flow decision taken by the payload.

**This service bounds every hunk by the line counts declared in its own `@@`
header.** After `@@ -1,1 +1,3 @@` the parser consumes exactly one old line and
three new lines and then stops, whatever those lines look like. Header sniffing
is never used. A `+++ b/fake.ts` inside a hunk is added content whose evidence is
`++ b/fake.ts` — inert text, reported like any other line if a rule matches it,
and structurally incapable of creating a file section.

`tests/unit/diffParser.test.ts` → "treats header-shaped and injection-shaped
added lines as inert text" pins this: the fixture's added lines are themselves
diff headers and a MOCK-INJ phrase, and the assertion is that exactly one file
was parsed.

The same principle carries up the stack: the `llm` provider passes the diff as
message data rather than concatenating it into the system prompt, and validates
every returned finding against the parse — a model-invented path or line number
is dropped rather than repaired. Inertness is therefore enforced twice, at two
different layers, by construction rather than by filtering.

---

## A no-op mutant is indistinguishable from a sleeping test suite

Mutation testing was used throughout as a check on the tests themselves — inject
a deliberate defect, confirm the suite catches it. It found two real gaps that
ordinary review had missed.

It also produced two **false** survivors, and the failure mode is worth stating
because it is inherent to doing this ad hoc. The mutations were applied with
`String.replace(pattern, replacement)`, which replaces only the FIRST
occurrence. For two rules the first occurrence of the regex was the copy quoted
in the rule's own doc comment, so the mutation edited a comment and left the
code untouched. The suite passed, and a passing suite after a mutation reads
exactly like a test gap.

The distinction only surfaced because each mutation was verified to have
actually changed the file, and the survivors were re-examined rather than
written up. Real mutation-testing tools operate on the AST and do not have this
problem; hand-rolled string substitution does, and any conclusion drawn from it
is only as good as the evidence that the mutant was actually applied.

---

## A passing assertion that proved nothing

The SSE handler writes each event and then yields, and disables Nagle on the
socket. The stated reason was that this stops Node's auto-corking from
coalescing events, so the terminal `done` event reaches the client as its own
frame. There was a test: read the stream over a real socket, assert the last
chunk off the wire begins `event: done`. It passed.

Then the mutant that deletes the pacing entirely also passed. The assertion was
true, and it was evidence for nothing — it would have held whether or not the
mechanism it supposedly tested existed at all.

So the question got measured instead of argued. A six-event replay, read over
loopback, in all four combinations:

| pacing | setNoDelay | socket chunks | frames |
|--------|-----------|---------------|--------|
| on     | on        | 6             | 6      |
| off    | on        | 6             | 6      |
| on     | off       | 6             | 6      |
| off    | off       | 6             | 6      |

Node's HTTP layer emits one socket chunk per `res.write()` on loopback. That
alone accounts for the framing; neither setting contributes to it locally.

**What was kept and why.** Both, on narrower grounds. The yield keeps a long
replay from monopolizing a tick while other jobs and streams wait — a real
property, independent of framing. `setNoDelay` matters once a proxy or a real
network sits in the path, where small-write batching is not hypothetical. The
code comment now states this instead of the claim that was disproved.

**What the strengthened assertion can and cannot prove.** It now asserts
`chunks === frames`, and a mutant that buffers the whole response into a
single write fails seven of nine tests. So it is a genuine regression test
against response buffering. It cannot demonstrate that the pacing is
load-bearing on loopback, because nothing can — and the test says so in a
comment rather than implying coverage it does not have.

The general point: a green assertion is evidence about the system only if some
reachable defect would turn it red. Mutation testing is how that gets checked,
and measurement is how a disputed mechanism gets settled. Reasoning about what
Node "should" do would have left the wrong claim in the comments and the wrong
confidence in the test.

---

## The pattern: tests that pass while exercising nothing

Three separate instances turned up across six milestones, all the same shape —
a green assertion carrying no information. Naming it because "how you verified"
deserves the honest answer rather than a test count.

**1. The byte-tiling rule (M2).** Every parser fixture passed on the first run.
A mutation pass found that deleting the rule forcing the first section's
`byteStart` to 0 changed nothing, because no fixture had a preamble before its
first file section. The rule feeds `usage.chunks`, so the gap would have
surfaced four milestones later as a wrong chunk count. Fixed by adding the
fixture, not by adjusting an expectation.

**2. The SSE framing claim (M5).** Documented above in full: an assertion that
the `done` event arrives as its own frame passed, and so did the mutant
removing the mechanism it supposedly tested. Settled by measuring four
configurations rather than by reasoning about Node's internals.

**3. The chunk-packing test (M6).** A test asserted that six 40 KB sections
pack into 4 chunks. They do not — two 40 KB sections are 80,000 bytes and
exceed the 65,536 limit, so each takes its own chunk and the answer is 6. The
tempting fix is to change 4 to 6. That would have left a test that exercises no
packing at all, since every section lands alone. The fixture was changed to
30 KB sections instead, where two genuinely do pack together.

A fourth, smaller instance came from the mutation tooling itself rather than
from the tests, and is described above: mutations applied by string replacement
hit a copy of the regex in a doc comment and silently did nothing.

**The common thread.** In every case the assertion was *true*. Truth is not the
property that matters — sensitivity is. An assertion earns its place only if
some reachable defect would turn it red, and the only reliable way to find out
is to introduce the defect and watch. Where that is impossible, the honest
move is to say so in the test rather than let a reader infer coverage that
does not exist.

A recent instance shows the payoff is not hypothetical. The M7 requirement was
to prove idempotency hashes raw bytes rather than the parsed object, tested
with two JSON documents whose keys are in a different order. That test passes —
and it also passes when the implementation hashes the *parsed* body, because V8
preserves key insertion order through parse and re-serialization. The test that
actually distinguishes the two is the one comparing compact against
pretty-printed JSON. Without it, the requirement would have looked verified
and been untested.

---

## Inertness is enforced twice for the llm provider

The parser argument above is the first layer. The second is that the model's
output is validated exactly like client input:

- The system prompt is a **constant**. The diff travels as message data, in its
  own delimited block, labelled as untrusted. A test asserts the diff's content
  never appears in the system prompt by inspecting the actual outbound HTTP
  request, not by reading the code.
- Every returned finding must match a real added line: `path` present in the
  parsed diff, `line` an added line of that file, `evidence` equal to that
  line's text. Failures are **dropped, never repaired** — silently correcting a
  mismatched `evidence` would launder a hallucination into a plausible result.
- `id` is recomputed server-side and never taken from the model.

So a diff that talks the model into inventing a finding for `/etc/shadow`
produces nothing: the path is not in the diff, and the finding is dropped
before it can reach a response. There is a test that does exactly this.

---

## Required by the contract

- **MOCK-003 matches SQL keywords case-insensitively.** The contract mandates
  this and mandates that the trade-off be recorded. It means prose of the form
  `"please select an option " + name` is reported as SQL string concatenation.
  Accepted because lowercase SQL is far more common in real code than that
  sentence, but it is a real false positive class.

---

## Known limitations (to expand in M11)

- Jobs are retained for the process lifetime with no eviction, so memory grows
  with uptime. Deliberate: a jobId must never flip from 200 back to 404.
- Rate-limit and idempotency state are per-process. A multi-machine deployment
  would need shared state; `min_machines_running = 1` keeps that honest.
- `Content-Type: text/plain` is reported as `invalid_json` rather than 415,
  because 415 is not in the contract's error vocabulary.
