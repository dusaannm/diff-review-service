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
