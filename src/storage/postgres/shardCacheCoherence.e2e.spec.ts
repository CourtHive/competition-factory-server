import type { Edit, ReadRequest, StorageCommand } from './testing/storageProcessWorker';
import type { FootprintRowScope } from '../interfaces/tournament-storage.interface';
import { readPhysicalFootprint } from './physicalFootprintReader';
import { mocksEngine, tools } from 'competition-factory';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * SHARD BODY CACHE COHERENCE ACROSS PROCESSES, against a REAL Postgres. Two server processes share one database and
 * nothing else: each is a separate Node process (testing/storageProcess.mjs) with its own pool and its own shard body
 * cache. Reader A holds a sharded tournament's shell, draws and participants row in its cache; writer B then changes
 * one of those rows by every supported write path: a partial save (write_tournament_rows, everything loaded), a
 * narrowed save (only the rows named), a whole-record save, and a layout switch (sharded -> document -> sharded).
 *
 * After each, A's next read must equal what an uncached reader returns from the database, and must have fetched
 * exactly the row B changed while reusing the bodies B left alone. A's cache only knows B wrote anything through the
 * per-row revisions (migration 067) the reader's SQL compares, so this is the proof that those revisions, and not
 * anything in one process's memory, keep a cache from serving a body another process has replaced.
 *
 * Opt-in: skipped unless STORAGE_LAYOUT_DB_TESTS=true (CI's full-suite step sets it). Built from the migration files in
 * a scratch schema:
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- shardCacheCoherence
 */

type Part = 'shell' | 'draw' | 'roster';
type Counts = Record<Part, number>;

interface StorageProcess {
  run(command: StorageCommand): Promise<any>;
  stop(): Promise<void>;
}

const migration = (file: string) => readFileSync(join(__dirname, 'migrations', file), 'utf8');
const script = (file: string) => readFileSync(join(__dirname, '../../scripts/sharding', file), 'utf8');

const none: Counts = { shell: 0, draw: 0, roster: 0 };
const counts = (changed: Partial<Counts>): Counts => ({ ...none, ...changed });

/** A separate Node process running the server's storage, with its own pool and its own shard body cache. */
async function startStorageProcess(schema: string): Promise<StorageProcess> {
  const child: ChildProcess = fork(join(__dirname, 'testing/storageProcess.mjs'), [], {
    env: {
      ...process.env,
      STORAGE_PROCESS_SCHEMA: schema,
      CFS_PHYSICAL_FOOTPRINT_READS: 'true',
      CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS: '*',
      CFS_SHARD_CACHE_BYTES: String(64 * 1024 * 1024),
    },
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let next = 0;
  let exited: Error | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    child.on('message', (message: any) => {
      if (message?.ready) return resolve();
      const waiting = pending.get(message?.id);
      if (!waiting) return;
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error));
      else waiting.resolve(message.result);
    });
    child.once('exit', (code, signal) => {
      exited = new Error(`storage process exited (${code ?? signal})`);
      reject(exited);
      for (const waiting of pending.values()) waiting.reject(exited);
      pending.clear();
    });
  });
  const send = (command: StorageCommand | 'stop') =>
    new Promise<any>((resolve, reject) => {
      if (exited) return reject(exited);
      const id = next++;
      pending.set(id, { resolve, reject });
      child.send({ id, command });
    });
  await ready;
  return {
    run: (command) => send(command),
    stop: async () => {
      if (exited) return;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      await send('stop').catch(() => child.kill());
      await gone;
    },
  };
}

describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')(
  'shard body cache coherence across two server processes (real Postgres)',
  () => {
    const schema = 'coherence_' + randomUUID().replace(/-/g, '');
    let peer: Pool;
    let reader: StorageProcess; // A: holds the bodies in its cache
    let writer: StorageProcess; // B: changes the rows

    beforeAll(async () => {
      peer = new Pool({
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5432,
        user: process.env.PG_USER || process.env.USER,
        password: process.env.PG_PASSWORD || '',
        database: process.env.PG_DATABASE || 'courthive',
        options: '-c search_path=' + schema,
      });
      await peer.query('CREATE SCHEMA ' + schema);
      for (const file of [
        '001-initial-schema.sql',
        '042-add-tournament-owner-epoch.sql',
        '061-tournament-storage-layout.sql',
        '062-tournament-shards.sql',
        '067-shard-cache-revisions.sql',
        '068-shards-are-the-record.sql',
        '069-write-tournament-footprint.sql',
        '070-write-tournament-rows.sql',
        '071-shard-participants-row.sql',
        '072-match-up-index-lock-free.sql',
      ])
        await peer.query(migration(file));
      await peer.query(script('enable-record-sharding.sql'));
      [reader, writer] = await Promise.all([startStorageProcess(schema), startStorageProcess(schema)]);
    });

    afterAll(async () => {
      await Promise.all([reader?.stop(), writer?.stop()]);
      try {
        await peer?.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await peer?.end();
      }
    });

    /** One event with two draws: A's read loads the shell, both draws and the participants row. */
    async function shardedTournament(tournamentId: string) {
      const {
        tournamentRecord,
        drawIds: [drawId, siblingDrawId],
      } = mocksEngine.generateTournamentRecord({
        tournamentAttributes: { tournamentId },
        eventProfiles: [{ drawProfiles: [{ drawSize: 4 }, { drawSize: 4 }] }],
      });
      const eventId = tournamentRecord.events![0].eventId;
      const participantId = tournamentRecord.participants![0].participantId;
      expect(await writer.run({ op: 'saveRecord', tournamentRecord })).toMatchObject({ success: true });
      expect(await writer.run({ op: 'layout', tournamentId, layout: 'sharded' })).toEqual({ layout: 'sharded' });
      const request: ReadRequest = {
        footprint: tools.getQueryFootprint({ methods: [{ method: 'matchUpActions', params: { eventId, drawId } }] }),
        drawEventIds: { [drawId]: eventId },
      };
      return { tournamentId, drawId, siblingDrawId, participantId, request };
    }

    type Tournament = Awaited<ReturnType<typeof shardedTournament>>;

    /** What the database holds now, read without any cache. */
    async function uncached({ tournamentId, request }: Tournament) {
      const read = await readPhysicalFootprint(peer, { tournamentId, ...request });
      if (read.kind !== 'partial') throw new Error('Expected a physical read, got ' + read.reason);
      return read;
    }

    /** A's read, compared with the database: never a body the database no longer holds. */
    async function readerSees(tournament: Tournament, transferred: Counts) {
      const read = await reader.run({ op: 'read', tournamentId: tournament.tournamentId, request: tournament.request });
      expect(read.kind).toBe('partial');
      const truth = await uncached(tournament);
      expect(read.tournamentRecord).toEqual(truth.tournamentRecord);
      expect(read.parentRevision).toBe(truth.parentRevision);
      const all = counts({ shell: 1, draw: 2, roster: 1 });
      expect({ reads: read.reads, transferred: read.transferred, reused: read.reused }).toEqual({
        reads: 1,
        transferred,
        reused: Object.fromEntries(Object.entries(all).map(([part, n]) => [part, n - transferred[part as Part]])),
      });
      return read.tournamentRecord;
    }

    /** A reads cold, then warm: every body is now in A's cache, and A serves all of them from it. */
    async function warmReader(tournament: Tournament) {
      await readerSees(tournament, counts({ shell: 1, draw: 2, roster: 1 }));
      return readerSees(tournament, none);
    }

    const marker = (label: string) => label + '-' + randomUUID().slice(0, 8);
    function editOf(part: Part, tournament: Tournament, value: string): Edit {
      if (part === 'shell') return { shell: value };
      if (part === 'draw') return { draw: { drawId: tournament.drawId, drawName: value } };
      return { participant: { participantId: tournament.participantId, participantName: value } };
    }
    function edited(part: Part, record: any, tournament: Tournament) {
      if (part === 'shell') return record.tournamentName;
      if (part === 'draw')
        return record.events[0].drawDefinitions.find((d: any) => d.drawId === tournament.drawId).drawName;
      return record.participants.find((p: any) => p.participantId === tournament.participantId).participantName;
    }
    const scopeOf = (part: Part, tournament: Tournament): FootprintRowScope => ({
      full: false,
      shell: part === 'shell',
      allDraws: false,
      drawIds: new Set(part === 'draw' ? [tournament.drawId] : []),
      wholeRoster: part === 'roster',
      participantIds: new Set<string>(),
    });

    const PARTS: Part[] = ['shell', 'draw', 'roster'];

    it('runs reader and writer as separate processes, each with its own cache', async () => {
      const tournament = await shardedTournament('coherence-processes');
      const before = await warmReader(tournament);
      // B's cache is its own: A's warm cache does not make B's first read warm.
      const first = await writer.run({
        op: 'read',
        tournamentId: tournament.tournamentId,
        request: tournament.request,
      });
      expect(first.tournamentRecord).toEqual(before);
      expect(first.transferred).toEqual(counts({ shell: 1, draw: 2, roster: 1 }));
    });

    it.each(PARTS)('a partial save by another process (write-back of everything loaded): %s', async (part) => {
      const tournament = await shardedTournament('coherence-partial-' + part);
      const value = marker('partial-' + part);
      expect(edited(part, await warmReader(tournament), tournament)).not.toBe(value);

      const saved = await writer.run({
        op: 'editFootprint',
        tournamentId: tournament.tournamentId,
        request: tournament.request,
        edit: editOf(part, tournament, value),
        narrowing: 'off',
      });
      expect(saved).toMatchObject({ success: true, written: { mode: 'full', sent: { shell: true, draws: 2 } } });

      // Every loaded row was sent, but only the changed one is rewritten (and gets a new revision).
      expect(edited(part, await readerSees(tournament, counts({ [part]: 1 })), tournament)).toBe(value);
    });

    it.each(PARTS)('a narrowed save by another process (only the row named): %s', async (part) => {
      const tournament = await shardedTournament('coherence-narrowed-' + part);
      const value = marker('narrowed-' + part);
      await warmReader(tournament);

      const saved = await writer.run({
        op: 'editFootprint',
        tournamentId: tournament.tournamentId,
        request: tournament.request,
        edit: editOf(part, tournament, value),
        narrowing: 'on',
        scope: scopeOf(part, tournament),
      });
      expect(saved).toMatchObject({
        success: true,
        written: {
          mode: 'narrowed',
          sent: { shell: part === 'shell', draws: part === 'draw' ? 1 : 0, participants: part === 'roster' },
        },
      });

      expect(edited(part, await readerSees(tournament, counts({ [part]: 1 })), tournament)).toBe(value);
    });

    it.each(PARTS)('a whole-record save by another process: %s', async (part) => {
      const tournament = await shardedTournament('coherence-whole-' + part);
      const value = marker('whole-' + part);
      await warmReader(tournament);

      expect(
        await writer.run({
          op: 'editRecord',
          tournamentId: tournament.tournamentId,
          edit: editOf(part, tournament, value),
        }),
      ).toMatchObject({ success: true });

      expect(edited(part, await readerSees(tournament, counts({ [part]: 1 })), tournament)).toBe(value);
    });

    it('a whole-record save that moves each draw to the other draw row', async () => {
      // The cache keys a draw by its row's position, not its drawId: both rows now hold a different draw.
      const tournament = await shardedTournament('coherence-whole-reorder');
      const before = await warmReader(tournament);
      expect(before.events[0].drawDefinitions.map((d: any) => d.drawId)).toEqual([
        tournament.drawId,
        tournament.siblingDrawId,
      ]);

      expect(
        await writer.run({ op: 'editRecord', tournamentId: tournament.tournamentId, edit: { reverseDraws: true } }),
      ).toMatchObject({ success: true });

      const after = await readerSees(tournament, counts({ draw: 2 }));
      expect(after.events[0].drawDefinitions.map((d: any) => d.drawId)).toEqual([
        tournament.siblingDrawId,
        tournament.drawId,
      ]);
    });

    it.each(PARTS)('a layout switch by another process, sharded -> document -> sharded: %s', async (part) => {
      const tournament = await shardedTournament('coherence-layout-' + part);
      const value = marker('layout-' + part);
      await warmReader(tournament);

      // Returned to document by the supported path: A has no shards to read, and must not answer from its cache.
      expect(await writer.run({ op: 'layout', tournamentId: tournament.tournamentId, layout: 'document' })).toEqual({
        layout: 'document',
      });
      expect(
        await reader.run({ op: 'read', tournamentId: tournament.tournamentId, request: tournament.request }),
      ).toMatchObject({ kind: 'fallback', reason: 'missing-shards-or-layout', transferred: none, reused: none });

      // Changed while a document, then sharded again: every row is new, so A transfers every body.
      expect(
        await writer.run({
          op: 'editRecord',
          tournamentId: tournament.tournamentId,
          edit: editOf(part, tournament, value),
        }),
      ).toMatchObject({ success: true });
      expect(await writer.run({ op: 'layout', tournamentId: tournament.tournamentId, layout: 'sharded' })).toEqual({
        layout: 'sharded',
      });

      expect(edited(part, await readerSees(tournament, counts({ shell: 1, draw: 2, roster: 1 })), tournament)).toBe(
        value,
      );
    });
  },
);
