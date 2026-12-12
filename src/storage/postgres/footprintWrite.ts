import type { DrawLocation, FootprintRowScope, FootprintSaveBasis } from '../interfaces/tournament-storage.interface';

/**
 * What a partly loaded sharded tournament writes back (migration 069 `write_tournament_footprint`): its shell, the
 * draws it loaded, each to the row it was read from, and its participants row. Every other draw row is left alone.
 *
 * Refused, with nothing to write, when the mutated record no longer fits the rows it was read from: an event added,
 * removed or reordered, a loaded draw gone, moved to another event or reordered, a draw that was not loaded, or a
 * roster that was not loaded. The factory plans every mutation that changes those as whole-record, so a refusal here
 * means a footprint was declared too narrow; the caller reports it and saves nothing.
 */
export type FootprintWritePayload =
  { shell: Record<string, any>; draws: FootprintDrawRow[]; participants: any[] | null } | { refused: string };

export interface FootprintDrawRow {
  event_ord: number;
  ord: number;
  event_id: string;
  draw_id: string;
  draw: any;
}

export function footprintWritePayload(tournamentRecord: any, basis: FootprintSaveBasis): FootprintWritePayload {
  if (!tournamentRecord?.tournamentId) return { refused: 'no tournamentId' };
  // The participants row is written whole, so it must have been read.
  if (!basis.loadedFootprint.shards.includes('participants')) return { refused: 'roster not loaded' };

  const { events } = tournamentRecord;
  if (!Array.isArray(events) || events.length !== basis.eventIds.length) return { refused: 'events changed' };
  if (events.some((event: any, index: number) => event?.eventId !== basis.eventIds[index]))
    return { refused: 'events changed' };

  const draws: FootprintDrawRow[] = [];
  const written = new Set<string>();
  for (const [eventOrd, event] of events.entries()) {
    let previousOrd = -1;
    for (const draw of event.drawDefinitions ?? []) {
      const location: DrawLocation | undefined = basis.drawLocations[draw?.drawId];
      if (!location) return { refused: `draw ${draw?.drawId} was not loaded` };
      if (location.eventOrd !== eventOrd || location.eventId !== event.eventId)
        return { refused: `draw ${draw.drawId} moved` };
      if (location.ord <= previousOrd || written.has(draw.drawId)) return { refused: `draw ${draw.drawId} reordered` };
      previousOrd = location.ord;
      written.add(draw.drawId);
      draws.push({ event_ord: eventOrd, ord: location.ord, event_id: event.eventId, draw_id: draw.drawId, draw });
    }
  }
  const lost = Object.keys(basis.drawLocations).find((drawId) => !written.has(drawId));
  if (lost) return { refused: `draw ${lost} removed` };

  // The shell exactly as shard_tournament (062) cuts it: an array of participants or draws is emptied, anything else
  // is kept as it is. Copies, never the live record, which the projection reads after the save.
  const shell: Record<string, any> = {
    ...tournamentRecord,
    events: events.map((event: any) =>
      Array.isArray(event.drawDefinitions) ? { ...event, drawDefinitions: [] } : event,
    ),
  };
  const participants = Array.isArray(tournamentRecord.participants) ? tournamentRecord.participants : null;
  if (participants) shell.participants = [];

  return { shell, draws, participants };
}

/** What `write_tournament_rows` (migration 071) is sent: the rows to write, each where the read found it. */
export interface FootprintRowsPayload {
  /** Null: the shell is not written. */
  shell: Record<string, any> | null;
  draws: FootprintDrawRow[];
  /** The whole participants array (one row, written whole), or null: the participants row is not written. */
  participants: any[] | null;
  /** Set when the rows are everything loaded rather than what the notices named, and why. */
  fullReason?: string;
}

/**
 * The rows a partly loaded sharded tournament writes back. With no scope, or a scope that is `full`, that is everything
 * it loaded, as 069 writes it. With a scope, only the rows the notices named: the shell when a topic outside the draws
 * fired, the draws named, and the participants row, whole, when any participant was named or the roster changed.
 *
 * Every fit check of `footprintWritePayload` runs first and over everything loaded, narrowed or not: a record that no
 * longer fits the rows it was read from is refused whatever its notices say.
 */
export function footprintRowsPayload(
  tournamentRecord: any,
  basis: FootprintSaveBasis,
  scope?: FootprintRowScope,
): FootprintRowsPayload | { refused: string } {
  const whole = footprintWritePayload(tournamentRecord, basis);
  if ('refused' in whole) return whole;

  if (!scope || scope.full)
    return { ...whole, fullReason: scope?.fullReason ?? 'not narrowed' };

  const draws = scope.allDraws ? whole.draws : whole.draws.filter((row) => scope.drawIds.has(row.draw_id));
  const participants = scope.wholeRoster || scope.participantIds.size ? whole.participants : null;
  return { shell: scope.shell ? whole.shell : null, draws, participants };
}

/** What `write_tournament_rows` reports had changed among the rows it was sent. */
export interface FootprintRowsChanged {
  shell: boolean;
  draws: string[];
  participants: boolean;
}

/**
 * Rows that changed but that the notices did not name: what a narrowed save would have left unwritten. Empty means
 * narrowing this save would have written everything that changed. Only meaningful for a save sent `full`, which is
 * why shadow mode sends everything loaded and asks this afterwards.
 */
export function narrowingMisses(scope: FootprintRowScope, changed: FootprintRowsChanged): string[] {
  if (scope.full) return [];
  const misses: string[] = [];
  if (changed.shell && !scope.shell) misses.push('shell');
  if (!scope.allDraws)
    for (const drawId of changed.draws) if (!scope.drawIds.has(drawId)) misses.push(`draw ${drawId}`);
  if (changed.participants && !scope.wholeRoster && !scope.participantIds.size) misses.push('participants');
  return misses;
}
