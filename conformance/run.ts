import { writeFileSync, readFileSync } from 'node:fs';
import { Client, TransportError } from './client.ts';
import { Recorder, summarize, type CaseResult, type RunReport } from './harness.ts';
import {
  runAuth,
  runCacheAndIdempotency,
  runChunking,
  runErrors,
  runHealthAndSpec,
  runRateLimit,
  runReviews,
  runStream,
} from './cases.ts';

const EXIT_OK = 0;
const EXIT_FAILURES = 1;
const EXIT_PREFLIGHT = 2;
const EXIT_USAGE = 3;

interface Args {
  baseUrl: string;
  token: string;
  json?: string;
  waitForRefill: boolean;
  skipRateLimit: boolean;
}

function usage(message?: string): never {
  if (message !== undefined) console.error(`error: ${message}\n`);
  console.error(
    [
      'usage:',
      '  conformance/run.ts --base-url <url> [--token <token>] [options]',
      '  conformance/run.ts --compare <a.json> <b.json>',
      '',
      'options:',
      '  --json <path>        write the full report as JSON (for --compare)',
      '  --wait-for-refill    spend ~60s refilling the rate-limit bucket so the',
      '                       full-burst case can be decided instead of skipped',
      '  --skip-rate-limit    omit the rate-limit suite entirely',
      '',
      'env: CONFORMANCE_BASE_URL, CONFORMANCE_TOKEN (or AUTH_TOKEN)',
    ].join('\n'),
  );
  process.exit(EXIT_USAGE);
}

function parseArgs(argv: string[]): Args {
  const args: Partial<Args> = { waitForRefill: false, skipRateLimit: false };

  const next = (index: number, flag: string): string => {
    const value = argv[index];
    if (value === undefined) usage(`${flag} needs a value`);
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    switch (flag) {
      case '--base-url':
        args.baseUrl = next((i += 1), '--base-url');
        break;
      case '--token':
        args.token = next((i += 1), '--token');
        break;
      case '--json':
        args.json = next((i += 1), '--json');
        break;
      case '--wait-for-refill':
        args.waitForRefill = true;
        break;
      case '--skip-rate-limit':
        args.skipRateLimit = true;
        break;
      default:
        usage(`unknown argument ${String(flag)}`);
    }
  }

  const baseUrl = args.baseUrl ?? process.env.CONFORMANCE_BASE_URL;
  const token = args.token ?? process.env.CONFORMANCE_TOKEN ?? process.env.AUTH_TOKEN;

  if (baseUrl === undefined) usage('--base-url is required');
  if (token === undefined) usage('--token (or CONFORMANCE_TOKEN) is required');

  return {
    baseUrl,
    token,
    ...(args.json === undefined ? {} : { json: args.json }),
    waitForRefill: args.waitForRefill === true,
    skipRateLimit: args.skipRateLimit === true,
  };
}

class PreflightError extends Error {}

/**
 * Establishes that we are talking to a healthy instance of THIS service with a
 * working token, before any assertion runs.
 *
 * Without this, a stale deploy, a cold start returning 502s, or a wrong token
 * produces a wall of assertion failures that all describe symptoms of one
 * problem. Every failure here names the actual cause and stops.
 */
async function preflight(client: Client): Promise<void> {
  let health;
  try {
    health = await client.request('/health', { auth: false });
  } catch (error) {
    if (error instanceof TransportError) {
      throw new PreflightError(
        `cannot reach ${client.baseUrl} — the service is down, the URL is wrong, or DNS/TLS ` +
          `failed.\n  cause: ${String((error.cause as Error | undefined)?.message ?? error.cause)}`,
      );
    }
    throw error;
  }

  if (health.status === 502 || health.status === 503 || health.status === 504) {
    throw new PreflightError(
      `${client.baseUrl}/health returned ${health.status} — the instance is starting, ` +
        'stopped, or the proxy has no healthy backend. Retry once it is up.',
    );
  }
  if (health.status !== 200) {
    throw new PreflightError(
      `${client.baseUrl}/health returned ${health.status}, expected 200.\n  body: ${health.text.slice(0, 200)}`,
    );
  }

  let healthBody: { status?: unknown; version?: unknown };
  try {
    healthBody = health.json();
  } catch {
    throw new PreflightError(
      `${client.baseUrl}/health did not return JSON — this does not look like the diff review ` +
        `service.\n  body: ${health.text.slice(0, 200)}`,
    );
  }
  if (healthBody.status !== 'ok') {
    throw new PreflightError(
      `${client.baseUrl}/health reported status ${JSON.stringify(healthBody.status)}, expected "ok"`,
    );
  }

  const spec = await client.request('/spec', { auth: false });
  if (spec.status !== 200) {
    throw new PreflightError(
      `${client.baseUrl}/spec returned ${spec.status} — /health is up but /spec is not, so this ` +
        'is probably a different service on the same host.',
    );
  }
  const specBody = spec.json<{ specVersion?: unknown; limits?: unknown }>();
  if (specBody.specVersion !== '1.0') {
    throw new PreflightError(
      `${client.baseUrl}/spec reports specVersion ${JSON.stringify(specBody.specVersion)}, ` +
        'expected "1.0" — the deployment is a different version of the contract than this harness.',
    );
  }
  if (typeof specBody.limits !== 'object' || specBody.limits === null) {
    throw new PreflightError(`${client.baseUrl}/spec has no limits object`);
  }

  // Pace submissions against the limit the service itself publishes, so the
  // harness never trips the limiter it is testing and mistakes that for a
  // service failure. The rate-limit suite opts out.
  const perMinute = (specBody.limits as { rateLimitPerMinute?: unknown }).rateLimitPerMinute;
  if (typeof perMinute !== 'number' || perMinute <= 0) {
    throw new PreflightError(`${client.baseUrl}/spec has no usable rateLimitPerMinute`);
  }
  client.paceSubmissions(perMinute);

  // A token check, distinct from every later auth assertion: a bad token would
  // otherwise fail every /v1 case with an unrelated-looking 401.
  const probe = await client.request('/v1/reviews/preflight-probe');
  if (probe.status === 401) {
    throw new PreflightError(
      `the token was rejected by ${client.baseUrl} (401 on an authenticated GET). Check ` +
        '--token / CONFORMANCE_TOKEN against the deployment\'s AUTH_TOKEN.',
    );
  }
  if (probe.status !== 404) {
    throw new PreflightError(
      `GET /v1/reviews/preflight-probe returned ${probe.status}, expected 404 for an unknown job`,
    );
  }

  console.log(
    `preflight ok — ${client.baseUrl} is healthy, spec 1.0, version ${String(healthBody.version)}\n`,
  );
}

function report(results: readonly CaseResult[]): void {
  let suite = '';
  for (const result of results) {
    if (result.suite !== suite) {
      suite = result.suite;
      console.log(`\n${suite}`);
    }
    const mark = result.status === 'pass' ? 'PASS' : result.status === 'fail' ? 'FAIL' : 'SKIP';
    console.log(`  ${mark}  ${result.name}`);
    if (result.detail !== undefined) console.log(`        ${result.detail}`);
  }
}

function compare(pathA: string, pathB: string): never {
  const a = JSON.parse(readFileSync(pathA, 'utf8')) as RunReport;
  const b = JSON.parse(readFileSync(pathB, 'utf8')) as RunReport;

  const key = (result: CaseResult): string => `${result.suite} :: ${result.name}`;
  const byKeyA = new Map(a.results.map((result) => [key(result), result]));
  const byKeyB = new Map(b.results.map((result) => [key(result), result]));
  const allKeys = [...new Set([...byKeyA.keys(), ...byKeyB.keys()])].sort();

  console.log(`comparing:\n  A  ${a.baseUrl}\n  B  ${b.baseUrl}\n`);

  const differences: string[] = [];
  for (const name of allKeys) {
    const left = byKeyA.get(name);
    const right = byKeyB.get(name);

    if (left === undefined || right === undefined) {
      differences.push(`${name}\n    only in ${left === undefined ? 'B' : 'A'}`);
      continue;
    }
    if (left.status === right.status) continue;

    differences.push(
      `${name}\n    A: ${left.status}${left.detail === undefined ? '' : ` — ${left.detail}`}` +
        `\n    B: ${right.status}${right.detail === undefined ? '' : ` — ${right.detail}`}`,
    );
  }

  if (differences.length === 0) {
    console.log('identical: every case has the same outcome in both runs.');
    process.exit(EXIT_OK);
  }

  console.log(`${differences.length} case(s) differ:\n`);
  for (const difference of differences) console.log(`  ${difference}\n`);
  console.log(
    'A case that passes locally and fails deployed is a DEPLOYMENT problem, not a contract\n' +
      'problem — look at proxy buffering, TLS, the container runtime, or env vars.',
  );
  process.exit(EXIT_FAILURES);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv[0] === '--compare') {
    const [, pathA, pathB] = argv;
    if (pathA === undefined || pathB === undefined) usage('--compare needs two report paths');
    compare(pathA, pathB);
  }

  const args = parseArgs(argv);
  const client = new Client({ baseUrl: args.baseUrl, token: args.token });

  try {
    await preflight(client);
  } catch (error) {
    if (error instanceof PreflightError) {
      console.error(`PREFLIGHT FAILED\n\n  ${error.message}\n`);
      console.error('No conformance cases were run.');
      process.exit(EXIT_PREFLIGHT);
    }
    throw error;
  }

  const startedAt = new Date();
  const recorder = new Recorder();

  await runHealthAndSpec(recorder, client);
  await runAuth(recorder, client);
  await runErrors(recorder, client);
  await runReviews(recorder, client);
  await runStream(recorder, client);
  await runChunking(recorder, client);
  await runCacheAndIdempotency(recorder, client);
  if (!args.skipRateLimit) {
    await runRateLimit(recorder, client, { waitForRefill: args.waitForRefill });
  }

  report(recorder.results);

  const counts = summarize(recorder.results);
  const runReport: RunReport = {
    baseUrl: client.baseUrl,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    results: recorder.results,
    counts,
  };

  if (args.json !== undefined) {
    writeFileSync(args.json, `${JSON.stringify(runReport, null, 2)}\n`);
    console.log(`\nreport written to ${args.json}`);
  }

  console.log(
    `\n${counts.pass} passed, ${counts.fail} failed, ${counts.inconclusive} inconclusive ` +
      `(${runReport.durationMs}ms against ${client.baseUrl})`,
  );

  process.exit(counts.fail > 0 ? EXIT_FAILURES : EXIT_OK);
}

main().catch((error: unknown) => {
  console.error('the harness itself failed:');
  console.error(error);
  process.exit(EXIT_FAILURES);
});
