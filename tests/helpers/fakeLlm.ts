import { createServer, type Server } from 'node:http';

export interface FakeLlmRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

export type FakeLlmResponder = (
  request: FakeLlmRequest,
  callIndex: number,
) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;

export interface FakeLlm {
  baseUrl: string;
  requests: FakeLlmRequest[];
  close: () => Promise<void>;
}

/**
 * A minimal stand-in for the Anthropic Messages endpoint.
 *
 * Real HTTP rather than a stubbed client: it exercises the SDK's own transport,
 * timeout and retry behaviour, and lets a test assert what actually went over
 * the wire — which is how the "diff never reaches the system prompt" claim is
 * checked rather than asserted.
 */
export async function startFakeLlm(responder: FakeLlmResponder): Promise<FakeLlm> {
  const requests: FakeLlmRequest[] = [];

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const request: FakeLlmRequest = {
        path: req.url ?? '',
        headers: req.headers,
        body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
      };
      requests.push(request);

      void Promise.resolve(responder(request, requests.length - 1)).then(
        ({ status = 200, body }) => {
          const payload = typeof body === 'string' ? body : JSON.stringify(body);
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(payload);
        },
        () => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{"type":"error","error":{"type":"api_error","message":"fake failure"}}');
        },
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A well-formed Messages response whose single text block is `payload` as JSON. */
export function messageWith(payload: unknown, stopReason = 'end_turn'): Record<string, unknown> {
  return {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5',
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  };
}
