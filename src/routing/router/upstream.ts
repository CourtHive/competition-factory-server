import type { IncomingMessage } from 'node:http';

/**
 * Which upstream serves a request. The router calls this once per request and per WebSocket upgrade, after resolving
 * the request's tournament and before opening the upstream connection.
 *
 * It is the one seam placement plugs into: R0 forwards everything to one process (`passThroughUpstream`); R4 chooses
 * the pool from the placement table and the process within it by bounded-load placement (`poolRouter.ts`;
 * Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §4, §9). It runs before a request's first byte is forwarded, so it answers
 * synchronously from what it has cached; only a tournament it has never seen makes it return a promise, while it reads
 * that tournament once. The request body is not read in the meantime: it waits in the socket, unbuffered.
 *
 * It may refuse a request instead (a request whose tournaments are placed in different pools); the router answers the
 * refusal itself and forwards nothing.
 */
export interface UpstreamChoiceInput {
  /** The resolved tournament, or undefined when the request names none. */
  tournamentId?: string;
  /** Every tournament the request names, the routing key first (several only from a comma-separated header). */
  tournamentIds?: readonly string[];
  request: IncomingMessage;
}

export interface UpstreamRefusal {
  status: number;
  error: string;
  /** The same request may succeed later (a placement in motion), so a client may resend it. */
  retryable: boolean;
  message?: string;
}

export type UpstreamChoice = URL | UpstreamRefusal;

export type ChooseUpstream = (input: UpstreamChoiceInput) => UpstreamChoice | Promise<UpstreamChoice>;

export const isRefusal = (choice: UpstreamChoice): choice is UpstreamRefusal => !(choice instanceof URL);

/**
 * R0's chooser: every request goes to the first configured upstream, whatever its tournament. The router is in
 * pass-through mode, so the only thing it changes is the hop, which is what R0 measures.
 */
export function passThroughUpstream(upstreams: readonly URL[]): (input: UpstreamChoiceInput) => URL {
  const [first] = upstreams;
  if (!first) throw new Error('passThroughUpstream: no upstream configured');
  return () => first;
}
