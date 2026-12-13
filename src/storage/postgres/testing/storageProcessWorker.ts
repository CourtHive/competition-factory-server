import type {
  FootprintNarrowing,
  FootprintRowScope,
  PhysicalFootprintRequest,
} from '../../interfaces/tournament-storage.interface';
import { PostgresTournamentStorage } from '../postgres-tournament.storage';
import { returnTournamentToDocument } from '../returnToDocument';
import { measureShardCache } from '../shardCacheObservation';
import { Pool } from 'pg';

/**
 * Test support: one server process's storage, driven over IPC by a spec (entry: storageProcess.mjs). It is built the
 * way the server builds it: a pool of its own and a PostgresTournamentStorage whose physical readers share this
 * process's shard body cache (CFS_PHYSICAL_FOOTPRINT_READS, CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS and
 * CFS_SHARD_CACHE_BYTES from the environment the spec forks it with). STORAGE_PROCESS_SCHEMA is the scratch schema.
 */

export type ReadRequest = Omit<PhysicalFootprintRequest, 'tournamentId' | 'authoritative'>;

/** A change to one row's body: the shell's name, one draw's name or one participant's name. */
export interface Edit {
  shell?: string;
  draw?: { drawId: string; drawName: string };
  participant?: { participantId: string; participantName: string };
  /** Reverse each event's draws: every draw row then holds a different draw at the same position. */
  reverseDraws?: boolean;
}

export type StorageCommand =
  | { op: 'read'; tournamentId: string; request: ReadRequest }
  | { op: 'saveRecord'; tournamentRecord: any }
  | { op: 'editRecord'; tournamentId: string; edit: Edit }
  | {
      op: 'editFootprint';
      tournamentId: string;
      request: ReadRequest;
      edit: Edit;
      narrowing: FootprintNarrowing;
      scope?: FootprintRowScope;
    }
  | { op: 'layout'; tournamentId: string; layout: 'document' | 'sharded' };

function applyEdit(record: any, edit: Edit) {
  if (edit.shell !== undefined) record.tournamentName = edit.shell;
  const draws = (record.events ?? []).flatMap((event: any) => event.drawDefinitions ?? []);
  if (edit.draw) {
    const draw = draws.find(({ drawId }: any) => drawId === edit.draw?.drawId);
    if (!draw) throw new Error(`draw ${edit.draw.drawId} is not in the record`);
    draw.drawName = edit.draw.drawName;
  }
  if (edit.participant) {
    const participant = record.participants?.find(
      ({ participantId }: any) => participantId === edit.participant?.participantId,
    );
    if (!participant) throw new Error(`participant ${edit.participant.participantId} is not in the record`);
    participant.participantName = edit.participant.participantName;
  }
  if (edit.reverseDraws) for (const event of record.events ?? []) event.drawDefinitions?.reverse();
}

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: Number(process.env.PG_PORT) || 5432,
  user: process.env.PG_USER || process.env.USER,
  password: process.env.PG_PASSWORD || '',
  database: process.env.PG_DATABASE || 'courthive',
  options: '-c search_path=' + process.env.STORAGE_PROCESS_SCHEMA,
});
const storage = new PostgresTournamentStorage(pool);

function reader(tournamentId: string) {
  const read = storage.readerForTournament(tournamentId);
  if (!read) throw new Error(`no physical reader for ${tournamentId}: check the forked environment`);
  return read;
}

async function run(command: StorageCommand) {
  switch (command.op) {
    case 'read': {
      // What this process's cache reused and what crossed the wire, for this read alone.
      const measure = measureShardCache(pool);
      try {
        const read = await reader(command.tournamentId)(command.request);
        return { ...read, ...measure.snapshot() };
      } finally {
        measure.close();
      }
    }
    case 'saveRecord':
      return storage.saveTournamentRecord({ tournamentRecord: command.tournamentRecord });
    case 'editRecord': {
      const fetched: any = await storage.fetchTournamentRecords({ tournamentId: command.tournamentId });
      const record = fetched.tournamentRecords?.[command.tournamentId];
      if (!record) throw new Error(`tournament ${command.tournamentId} not found`);
      applyEdit(record, command.edit);
      return storage.saveTournamentRecord({ tournamentRecord: record });
    }
    case 'editFootprint': {
      // As a partial mutation does it (executionQueuePartial.ts): an authoritative read, never from the cache, then
      // the rows written back to where that read found them.
      const read = await reader(command.tournamentId)({ ...command.request, authoritative: true });
      if (read.kind !== 'partial') throw new Error(`authoritative read fell back: ${read.reason}`);
      const record: any = read.tournamentRecord;
      const basis = {
        parentRevision: read.parentRevision,
        drawLocations: read.drawLocations,
        eventIds: (record.events ?? []).map((event: any) => event.eventId),
        loadedFootprint: read.loadedFootprint,
      };
      applyEdit(record, command.edit);
      return storage.saveTournamentFootprint({
        tournamentRecord: record,
        basis,
        scope: command.scope,
        narrowing: command.narrowing,
      });
    }
    case 'layout':
      if (command.layout === 'document')
        return { layout: await returnTournamentToDocument(pool, command.tournamentId) };
      return (
        await pool.query('SELECT set_tournament_storage_layout($1, $2) AS layout', [command.tournamentId, 'sharded'])
      ).rows[0];
  }
}

process.on('message', async ({ id, command }: { id: number; command: StorageCommand | 'stop' }) => {
  if (command === 'stop') {
    await pool.end();
    process.send?.({ id, result: 'stopped' }, () => process.exit(0));
    return;
  }
  try {
    process.send?.({ id, result: await run(command) });
  } catch (error: any) {
    process.send?.({ id, error: error?.stack ?? String(error) });
  }
});
process.send?.({ ready: process.pid });
