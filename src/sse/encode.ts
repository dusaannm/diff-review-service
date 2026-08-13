import type { SseEvent } from '../jobs/types.ts';

export const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
});

/**
 * `event: <name>\ndata: <json>\n\n`
 *
 * `seq` is internal bookkeeping and is never serialized.
 *
 * Framing safety rests entirely on JSON.stringify: `evidence` is verbatim
 * added-line text, so it can contain a `data:` or `event:` prefix, a carriage
 * return, or anything else a source file may hold. JSON escapes every control
 * character, so the serialized payload occupies exactly one line and cannot
 * terminate its own frame or forge a new one.
 */
export function encodeSseEvent(event: SseEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}
