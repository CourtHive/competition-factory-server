import type { ProjectionIntent } from './projectionTypes';

/**
 * Intents whose deltas read, from the stored record, nothing beyond the tournament's shell (its events with their
 * entries, its venues and extensions), its participants and the draws the batch names. Every other kind reads more (a
 * whole event's draws, every draw's schedule, entries held on draw definitions), so a batch holding one is built from
 * the whole record. A kind is added here only with a case in notice-completeness.spec.ts that proves its deltas are
 * the same from the reduced record.
 */
const DRAW_SCOPED = new Set<ProjectionIntent['kind']>([
  'matchUpResult',
  'flattenDraw',
  'draw',
  'touchTournament',
  'participantName',
  'deleteMatchUps',
  'deleteDraw',
]);

/**
 * The draws a batch of intents needs, when the batch can be built from the shell, the participants and those draws
 * alone; undefined when it needs the whole record. A batch that names no draw is built from the whole record too: the
 * footprint reader serves draw-scoped reads only.
 */
export function projectionDrawFootprint(intents: ProjectionIntent[]): string[] | undefined {
  const drawIds = new Set<string>();
  for (const intent of intents) {
    if (!DRAW_SCOPED.has(intent.kind)) return undefined;
    const drawId = (intent as { drawId?: unknown }).drawId;
    if (typeof drawId === 'string' && drawId) drawIds.add(drawId);
  }
  return drawIds.size ? [...drawIds].sort() : undefined;
}

/**
 * The record as a draw-scoped read returns it: every event and its entries, with only the named draws among its draw
 * definitions. For the specs that prove a batch's deltas do not depend on the draws it does not name.
 */
export function withinDraws<T extends { events?: any[] }>(record: T, drawIds: string[]): T {
  const named = new Set(drawIds);
  return {
    ...record,
    events: (record.events ?? []).map((event: any) => ({
      ...event,
      drawDefinitions: (event.drawDefinitions ?? []).filter((draw: any) => named.has(draw?.drawId)),
    })),
  };
}
