# AI Diff Review Service

An HTTP service that accepts a unified diff, analyzes it asynchronously, and
returns structured review findings by polling or by Server-Sent Events.

TypeScript (strict), Node 22, Fastify, Vitest, Docker, Fly.io. Storage is
in-memory behind a `JobStore` interface — no database, no Redis.

## Quick start

```bash
npm install
AUTH_TOKEN=dev-token npm run dev          # http://localhost:8080
```

```bash
curl -s localhost:8080/health
curl -s localhost:8080/spec

JOB=$(curl -s -X POST localhost:8080/v1/reviews \
  -H 'authorization: Bearer dev-token' \
  -H 'content-type: application/json' \
  -d '{"diff":"--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+console.log(a); // TODO\n"}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).jobId')

curl -s localhost:8080/v1/reviews/$JOB -H 'authorization: Bearer dev-token'
curl -sN localhost:8080/v1/reviews/$JOB/stream -H 'authorization: Bearer dev-token'
```

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Local server on port 8080, watch mode |
| `npm test` | Vitest — 296 unit and in-process HTTP tests |
| `npm run check` | `tsc --noEmit` + eslint |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run the compiled build |
| `npm run conformance -- --base-url <url> --token <token>` | Black-box conformance suite over HTTP |

## Configuration

Everything is read once into a frozen `Config` (`src/config.ts`), which is also
what `GET /spec` serializes — so the published limits cannot drift from the
ones the code enforces.

| Variable | Default | Notes |
|---|---|---|
| `AUTH_TOKEN` | — | **Required.** Bearer token(s), comma-separated. Missing = the process refuses to start. |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | |
| `MAX_PAYLOAD_BYTES` | `1048576` | Published by `/spec` |
| `CHUNK_BYTES` | `65536` | Published by `/spec` |
| `MAX_CONCURRENT_JOBS` | `4` | Published by `/spec` |
| `RATE_LIMIT_PER_MINUTE` | `30` | Published by `/spec` |
| `LLM_API_KEY` | unset | Absent is **not** a startup error — it becomes a failed job if the `llm` provider is requested |
| `LLM_MODEL` | `claude-opus-5` | |
| `LLM_BASE_URL` | `https://api.anthropic.com` | |
| `LLM_TIMEOUT_MS` / `LLM_MAX_RETRIES` | `20000` / `2` | Also derive the job's wall-clock budget |

## API

| Route | Auth | Notes |
|---|---|---|
| `GET /health` | public | `{status, version, uptimeSeconds}` |
| `GET /spec` | public | Limits, derived from the running config |
| `POST /v1/reviews` | bearer | `{diff, options?: {provider, maxFindings}}` → `202 {jobId, status}` |
| `GET /v1/reviews/:jobId` | bearer | Status, usage, findings once `done`, error once `failed` |
| `GET /v1/reviews/:jobId/stream` | bearer | SSE: `status`, `finding`*, `done` |

Errors always use `{"error":{"code","message"}}` with a code from a closed set
of eight. `Idempotency-Key` is honoured on POST.

## Architecture

```
http/     routes, auth, rate limiting, raw-body parsing, the one error envelope
diff/     parser (pure, total) and the file-boundary chunker
rules/    one file per MOCK rule, plus the string-literal lexer MOCK-003 needs
findings/ the Finding type and the single ordering used everywhere
providers/ mock (deterministic) and llm (validated, zero trust)
jobs/     store, append-only event log, worker pool, lifecycle
```

`diff/`, `rules/` and `findings/` are pure — no HTTP, no clock, no I/O.
`providers/` depends on those, `jobs/` on `providers/`, `http/` on `jobs/`.
Nothing pure imports from `http/`, which is why the mock provider is
deterministic by construction rather than by promise.

Two decisions shape everything else. The **diff parser runs in the request
path**, because a 422 for unparseable input has to be in the HTTP response —
so `usage` is complete before the 202 and the worker only applies rules. And
each job owns an **append-only event log**; the SSE handler snapshots it and
subscribes in one synchronous block, so replay, cache hits and late subscribers
all reduce to reading one array from index 0.

## Live deployment

`https://xsolla-diff-review-aged-wind-7660.fly.dev` — one machine in `fra`.
(`xsolla-diff-review` was taken, hence the generated suffix.)

## Deploying

```bash
fly launch --no-deploy --copy-config --name <app> --region fra --ha=false
fly secrets set AUTH_TOKEN="$(openssl rand -hex 32)"
fly secrets set LLM_API_KEY=sk-ant-...    # optional; omit to run mock-only
fly deploy --ha=false
```

Secrets are never in `fly.toml` and never committed. The app pins
`min_machines_running = 1` with `auto_stop_machines = "off"`: a cold start
would blow the contract's 30-second budget on the first request after an idle
period. It runs single-machine on purpose — the job store, rate-limit bucket
and idempotency store are per-process, so a second machine would answer 404 for
a jobId its neighbour owns and double the effective rate limit.

## Verifying a deployment

```bash
npm run conformance -- --base-url https://<app>.fly.dev --token <token> --json deployed.json
npm run conformance -- --compare local.json deployed.json
```

The harness imports nothing from `src/` — it re-declares every constant the
contract fixes, so it checks the service against the document rather than
against the service's own idea of it. Exit codes: `0` pass, `1` evaluated and
failed, `2` preflight failed (unreachable, wrong service, bad token — nothing
was evaluated), `3` usage error.

## Documentation

- [`docs/decisions.md`](docs/decisions.md) — every judgment call and its reasoning
- [`docs/ai-log.md`](docs/ai-log.md) — rejected AI suggestions and flagged risks
- [`SUBMISSION.md`](SUBMISSION.md) — the writeup
