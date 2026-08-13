import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { testConfig } from '../../src/config.ts';
import { MINIMAL_DIFF } from '../helpers/diffs.ts';

const AUTHORIZED = { authorization: 'Bearer test-token' };
const MAX_PAYLOAD_BYTES = 1_048_576;

/**
 * The service registers a single catch-all REQUEST body parser. These tests pin
 * the two properties that depend on:
 *
 *  1. it must not touch the response path — M5 streams `text/event-stream`
 *     bodies that must reach the wire byte-for-byte, unserialized;
 *  2. it must still run when the request carries no Content-Type at all, so the
 *     raw-byte size check cannot be skipped by omitting a header.
 */
describe('catch-all content-type parser', () => {
  it('does not affect the response path: an event-stream body is sent verbatim', async () => {
    const app = buildApp({ config: testConfig() });

    // Stand-in for the M5 SSE route: same headers, same raw-write shape.
    app.get('/test-stream', async (_req, reply) => {
      return reply
        .header('content-type', 'text/event-stream')
        .header('cache-control', 'no-cache')
        .header('x-accel-buffering', 'no')
        .send('event: status\ndata: {"status":"running"}\n\nevent: done\ndata: {"total":0}\n\n');
    });

    const res = await app.inject({ method: 'GET', url: '/test-stream' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['x-accel-buffering']).toBe('no');
    // Byte-exact: no JSON serialization, no escaping, no re-framing.
    expect(res.body).toBe(
      'event: status\ndata: {"status":"running"}\n\nevent: done\ndata: {"total":0}\n\n',
    );
  });

  it('parses a JSON body sent with no Content-Type header', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: AUTHORIZED,
      payload: JSON.stringify({ diff: MINIMAL_DIFF }),
    });

    expect(res.statusCode).toBe(202);
  });

  it('still applies the raw-byte size check with no Content-Type header', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: AUTHORIZED,
      payload: '{'.repeat(MAX_PAYLOAD_BYTES + 1),
    });

    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
  });

  it('rejects unparseable bodies with no Content-Type header as invalid_json', async () => {
    const app = buildApp({ config: testConfig() });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reviews',
      headers: AUTHORIZED,
      payload: 'not json at all',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_json');
  });
});
