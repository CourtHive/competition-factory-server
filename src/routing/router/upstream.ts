import type { IncomingMessage } from 'node:http';

/**
 * Which upstream serves a request. The router calls this once per request and per WebSocket upgrade, after resolving
 * the request's tournament and before opening the upstream connection.
 *
 * It is the one seam placement plugs into: R0 forwards everything to one process; R3 replaces the chooser with
 * in-pool placement over the pool's live processes, and R4 with the placement table
 * (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §4, §9). It must be synchronous and cheap, since it runs before every
 * request's first byte is forwarded.
 */
export interface UpstreamChoiceInput {
  /** The resolved tournament, or undefined when the request names none. */
  tournamentId?: string;
  request: IncomingMessage;
}

export type ChooseUpstream = (input: UpstreamChoiceInput) => URL;

/**
 * R0's chooser: every request goes to the first configured upstream, whatever its tournament. The router is in
 * pass-through mode, so the only thing it changes is the hop, which is what R0 measures.
 */
export function passThroughUpstream(upstreams: readonly URL[]): ChooseUpstream {
  const [first] = upstreams;
  if (!first) throw new Error('passThroughUpstream: no upstream configured');
  return () => first;
}
