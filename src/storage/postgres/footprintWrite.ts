import type { DrawLocation, FootprintSaveBasis } from '../interfaces/tournament-storage.interface';

/**
 * What a partly loaded sharded tournament writes back (migration 069 `write_tournament_footprint`): its shell, the
 * draws it loaded, each to the row it was read from, and its roster. Every other draw row is left alone.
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
  // The whole roster is written back, so it must have been read whole.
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
