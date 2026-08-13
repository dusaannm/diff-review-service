import type { FastifyReply } from 'fastify';
import { subscribe } from '../../jobs/events.ts';
import { isTerminal, type JobRecord, type SseEvent } from '../../jobs/types.ts';
import { SSE_HEADERS, encodeSseEvent } from '../../sse/encode.ts';

function isTerminalEvent(event: SseEvent): boolean {
  return event.event === 'done' || (event.event === 'status' && event.data.status === 'failed');
}

/**
 * Yields between event writes.
 *
 * Measured, not assumed: on loopback, Node's HTTP layer already emits one
 * socket chunk per `res.write()`, with or without this yield and with or
 * without Nagle disabled — a six-event replay arrives as six chunks in all
 * four combinations. So this is NOT what produces per-event framing locally.
 *
 * It is kept for two reasons that do hold: a replay of a large log must not
 * monopolize a tick while other jobs and streams are waiting, and on a real
 * network with a proxy in front, write batching is a genuine concern rather
 * than a hypothetical one.
 */
function flushTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Streams a job's append-only log: replay from index 0, then live tail.
 *
 * CAPTURE AND WRITING ARE SEPARATE, and that separation is what makes both
 * guarantees hold at once:
 *
 *  - Capture is synchronous. The backlog is snapshotted and the subscription
 *    registered in one uninterrupted block, so no event can slip between the
 *    two and be lost or duplicated. Because `appendEvent` is synchronous too,
 *    nothing can interleave.
 *  - Writing is paced. Each event is written and then given an event-loop turn
 *    before the next, so a long replay never monopolizes a tick. See
 *    `flushTick` for what this does and does not buy.
 *
 * Pacing the writes without separating capture would reintroduce the race the
 * drain-then-subscribe design exists to prevent: any await between snapshotting
 * the backlog and registering the subscription is a window in which an event
 * can be appended and lost.
 */
export async function streamJob(reply: FastifyReply, job: JobRecord): Promise<void> {
  const res = reply.raw;

  // --- capture (synchronous, no awaits) ---------------------------------
  const pending: SseEvent[] = [...job.events];
  const alreadyCaptured = pending.length;
  let unsubscribe: () => void = () => undefined;
  let wake: (() => void) | undefined;

  // A job that is already terminal has a complete log (see decision E4), so the
  // snapshot is everything there will ever be and no subscription is needed.
  const subscribed = !isTerminal(job);
  if (subscribed) {
    unsubscribe = subscribe(job, (event) => {
      if (event.seq < alreadyCaptured) return;
      pending.push(event);
      wake?.();
    });
  }
  // ----------------------------------------------------------------------

  reply.hijack();

  let clientGone = false;
  const onClose = (): void => {
    clientGone = true;
    wake?.();
  };
  res.on('close', onClose);

  res.writeHead(200, { ...SSE_HEADERS });
  // Nagle would hold small frames back waiting for more data; an event stream
  // wants each frame on the wire as soon as it is written.
  res.socket?.setNoDelay(true);
  res.flushHeaders();

  try {
    let sawTerminal = false;

    while (!sawTerminal && !clientGone) {
      const event = pending.shift();

      if (event === undefined) {
        // Nothing buffered: either we hold the complete log, or more is coming
        // through the subscription and we wait to be woken.
        if (!subscribed) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        continue;
      }

      res.write(encodeSseEvent(event));
      sawTerminal = isTerminalEvent(event);
      if (!sawTerminal) await flushTick();
    }
  } finally {
    unsubscribe();
    res.off('close', onClose);
    if (!clientGone) res.end();
  }
}
