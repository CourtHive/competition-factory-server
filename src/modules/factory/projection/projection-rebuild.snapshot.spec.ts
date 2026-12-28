import { mocksEngine, tournamentEngine } from 'competition-factory';
import { defined } from '../../../tests/helpers/defined';

import { SNAPSHOT_OWNED_TABLES, TABLE_MATCH_UPS } from './projectionConstants';
import { ProjectionRebuildService } from './projection-rebuild.service';
import { buildSnapshotDeltas } from './buildSnapshotDeltas';

/**
 * A rebuild must leave the read model EQUAL to the record, not merely a superset of it. Upserts are derived from what
 * is in the record, so the rows of a draw removed from it are never named again; only a purge clears them. The rebuild
 * therefore enqueues a snapshot span: begin (with its purge scope), the upserts, end.
 */
function makeRecord() {
  return mocksEngine.generateTournamentRecord({
    drawProfiles: [{ drawSize: 8 }, { drawSize: 4 }],
    nonRandom: 1,
  }).tournamentRecord;
}

function makeService(tournamentRecord: any) {
  const outbox: any = {
    isEnabled: true,
    enqueue: vi.fn(),
    readForProjection: vi.fn().mockResolvedValue({ tournamentRecord, updatedAt: 'v1' }),
    enqueueIfUnchanged: vi.fn().mockResolvedValue('enqueued'),
  };
  const service = new ProjectionRebuildService({} as any, outbox);
  return { service, outbox };
}

async function rebuiltDeltas(tournamentRecord: any): Promise<any[]> {
  const { service, outbox } = makeService(tournamentRecord);
  const count = await service.rebuildTournament(tournamentRecord.tournamentId);
  const { deltas } = outbox.enqueueIfUnchanged.mock.calls[0][0];
  expect(count).toBe(deltas.length);
  return deltas;
}

const body = (deltas: any[]) => deltas.slice(1, -1);
const withoutSpanId = (deltas: any[]) =>
  deltas.map((delta) => {
    const copy = { ...delta };
    delete copy.snapshotId;
    return copy;
  });

describe('ProjectionRebuildService.rebuildTournament — a snapshot span', () => {
  it('enqueues one complete span: begin with the purge scope, the body, end with its count', async () => {
    const tournamentRecord = makeRecord();
    const deltas = await rebuiltDeltas(tournamentRecord);

    const [begin, end] = [deltas[0], deltas[deltas.length - 1]];
    expect(begin.op).toBe('snapshot_begin');
    expect(end.op).toBe('snapshot_end');
    expect(begin.key.snapshotId).toBeTruthy();
    expect(end.key.snapshotId).toBe(begin.key.snapshotId);
    expect(begin.row).toEqual({ tables: [...SNAPSHOT_OWNED_TABLES], source: 'rebuild' });
    expect(end.row).toEqual({ deltaCount: deltas.length - 2, source: 'rebuild' });

    // The purge scope covers the table whose orphans motivated the change.
    expect(begin.row.tables).toContain(TABLE_MATCH_UPS);
    // Every body row names its span, so the consumer selects the span by id.
    expect(body(deltas).every((delta) => delta.snapshotId === begin.key.snapshotId)).toBe(true);
    expect(body(deltas).some((delta) => delta.table === TABLE_MATCH_UPS)).toBe(true);
  });

  it('carries the same body a wholesale save projects, so rebuild and save cannot diverge', async () => {
    const tournamentRecord = makeRecord();
    const rebuilt = await rebuiltDeltas(tournamentRecord);
    const saved = await buildSnapshotDeltas({ tournamentRecord, snapshotId: 'save', source: 'save' });

    expect(withoutSpanId(body(rebuilt))).toEqual(withoutSpanId(body(saved)));
  });

  it('after a draw is deleted, names none of its rows: the purge removes them and nothing re-inserts them', async () => {
    const tournamentRecord = makeRecord();
    // Each draw profile is its own event; the second event's draw is the one deleted.
    const event = defined(tournamentRecord.events)[1];
    const removed = defined(event.drawDefinitions)[0].drawId;

    const before = await rebuiltDeltas(tournamentRecord);
    const removedMatchUpIds = body(before)
      .filter((delta) => delta.table === TABLE_MATCH_UPS && delta.row?.draw_id === removed)
      .map((delta) => delta.key.match_up_id);
    // The draw had match-up rows: what the deletion has to remove.
    expect(removedMatchUpIds.length).toBeGreaterThan(0);

    tournamentEngine.setState(tournamentRecord);
    const deletion: any = tournamentEngine.deleteDrawDefinitions({ eventId: event.eventId, drawIds: [removed] });
    expect(deletion.success).toBe(true);
    const { tournamentRecord: after } = tournamentEngine.getTournament();

    const deltas = await rebuiltDeltas(after);
    expect(deltas[0].row.tables).toContain(TABLE_MATCH_UPS);
    const named = new Set(
      body(deltas)
        .map((delta) => delta.key?.match_up_id)
        .filter(Boolean),
    );
    for (const matchUpId of removedMatchUpIds) expect(named.has(matchUpId)).toBe(false);
    expect(body(deltas).some((delta) => delta.row?.draw_id === removed || delta.key?.draw_id === removed)).toBe(false);
  });

  it('gives each rebuild its own span id, so two rebuilds in the queue never share a span', async () => {
    const tournamentRecord = makeRecord();
    const first = await rebuiltDeltas(tournamentRecord);
    const second = await rebuiltDeltas(tournamentRecord);
    expect(first[0].key.snapshotId).not.toBe(second[0].key.snapshotId);
  });
});
