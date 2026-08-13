import { request } from 'node:http';
import type { FastifyInstance } from 'fastify';

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  /** The complete body. */
  body: Buffer;
  /** Each chunk as it arrived off the socket, preserving framing. */
  chunks: Buffer[];
}

export async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return `http://127.0.0.1:${address.port}`;
}

/**
 * Reads a response to completion over a real socket, keeping both the full
 * body and the individual chunks. `inject` cannot be used for the streaming
 * assertions: it models the response as one buffer and erases framing.
 */
export function fetchRaw(
  url: string,
  options: {
    token?: string;
    method?: string;
    body?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<RawResponse> {
  const { token, method = 'GET', body, headers: extraHeaders } = options;

  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...extraHeaders };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const req = request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          chunks,
        });
      });
      res.on('error', reject);
    });

    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
