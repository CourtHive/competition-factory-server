import { fetchPartialForMutation } from 'src/modules/factory/helpers/executionQueuePartial';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { commandFingerprint, CommandReceipts } from './commandReceipts';
import type { ShardBodyCache } from './shardBodyCache';
import { getPostgresConfig } from './postgres.config';
import { mocksEngine } from 'competition-factory';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * THE SHARD CACHE ON THE WRITE PATH (CFS_SHARD_CACHE_WRITE_PATH; Mentat planning/CFS_HIVE_SCALE_PROGRAM.md, 2.2) against
 * a REAL Postgres. A mutation's locked fetch may reuse a cached body only when the statement that returns the parent
 * revision the save is checked against also finds the body's row at the cached revision; it keeps the bodies it
 * transferred only once its command has committed, and never a row its save changed; the record it hands over is the
 * reader's own, so nothing a mutation does to it reaches the cache; and a quarantined tournament never reaches it.
 * The equivalence and fault specs of 1.3 (partialShardMutations, storageFaults) run with it on as well.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- shardCacheWritePath
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')('shard cache write path (real Postgres)', () => {
  const schema = 'shard_write_path_' + randomUUID().replace(/-/g, '');
  const tournamentId = 'shard-write-path';
  let peer: Pool, pool: Pool, otherPool: Pool;
  let template: any, drawId: string, matchUpId: string;

  const footprint = () => ({
    tournament: false,
    shards: ['shell', 'draw', 'drawParticipants'] as any[],
    drawIds: [drawId],
    eventIds: [],
    wholeRecordMethods: [],
  });

  /** A process's storage with the write path on (or off), and its cache. */
  function writer(writePath = true, on = pool) {
    vi.stubEnv('CFS_SHARD_CACHE_WRITE_PATH', writePath ? 'true' : '');
    const storage = new PostgresTournamentStorage(on);
    const cache: ShardBodyCache = (storage as any).shardCache;
    expect(cache?.enabled).toBe(true);
    return { storage, cache, reader: storage.readerForTournament(tournamentId)! };
  }

  const lockedRead = async (reader: any) => {
    const result: any = await reader({ footprint: footprint(), authoritative: true });
    expect(result.kind).toBe('partial');
    return result;
  };
  const basisOf = (result: any) => ({
    parentRevision: result.parentRevision,
    drawLocations: result.drawLocations,
    eventIds: result.tournamentRecord.events.map((e: any) => e.eventId),
    loadedFootprint: result.loadedFootprint,
    ...(result.retainAfterSave && { retainAfterSave: result.retainAfterSave }),
  });
  const drawOf = (record: any) =>
    record.events.flatMap((e: any) => e.drawDefinitions ?? []).find((d: any) => d.drawId === drawId);

  async function prepare() {
    await peer.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
    await peer.query('TRUNCATE command_receipts, shard_drift_quarantine');
    const { storage } = writer(false);
    expect((await storage.saveTournamentRecord({ tournamentRecord: structuredClone(template) })).success).toBe(true);
    await peer.query("SELECT set_tournament_storage_layout($1, 'sharded')", [tournamentId]);
  }

  /** The committed revision of each row the cache can hold for this footprint. */
  async function committedTokens() {
    const one = async (sql: string, args: unknown[]) => (await peer.query(sql, args)).rows[0]?.token;
    return {
      shell: await one('SELECT cache_revision::text AS token FROM tournament_shells WHERE tournament_id=$1', [
        tournamentId,
      ]),
      roster: await one('SELECT cache_revision::text AS token FROM tournament_rosters WHERE tournament_id=$1', [
        tournamentId,
      ]),
      draw: await one(
        'SELECT cache_revision::text AS token FROM draw_definitions WHERE tournament_id=$1 AND draw_id=$2',
        [tournamentId, drawId],
      ),
    };
  }
  /** The tokens the cache holds for this footprint (shell, the draw, the participants row). */
  function cachedTokens(cache: ShardBodyCache) {
    const snapshot = cache.snapshot(tournamentId, [drawId], undefined, true);
    try {
      return {
        shell: snapshot.shell?.token,
        roster: snapshot.roster?.token,
        draw: [...snapshot.draws.values()][0]?.token,
      };
    } finally {
      snapshot.release();
    }
  }

  function durable(intent: any) {
    return {
      ...intent,
      commandId: randomUUID(),
      commandActor: 'write-path-test',
      commandFingerprint: commandFingerprint(intent),
    };
  }

  beforeAll(async () => {
    const config = { ...getPostgresConfig(), options: `-c search_path=${schema}` };
    peer = new Pool(config);
    await peer.query(`CREATE SCHEMA ${schema}`);
    for (const name of [
      '001-initial-schema',
      '039-add-projection-outbox',
      '042-add-tournament-owner-epoch',
      '045-add-participation-index',
      '046-participation-issuing-organisation',
      '047-add-calendar-tournaments',
      '054-command-receipts',
      '055-projection-snapshot-id-and-requests',
      '061-tournament-storage-layout',
      '062-tournament-shards',
      '067-shard-cache-revisions',
      '068-shards-are-the-record',
      '069-write-tournament-footprint',
      '070-write-tournament-rows',
      '071-shard-participants-row',
      '072-match-up-index-lock-free',
      '079-tournament-updated-at-advances',
    ])
      await peer.query(await readFile(join(__dirname, 'migrations', `${name}.sql`), 'utf8'));
    await peer.query(await readFile(join(__dirname, '../../scripts/sharding/enable-record-sharding.sql'), 'utf8'));
    await peer.query(await readFile(join(__dirname, 'migrations', '081-shard-drift-quarantine.sql'), 'utf8'));
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', tournamentId);
    vi.stubEnv('CFS_SHARD_CACHE_BYTES', '');
    pool = new Pool({ ...config, max: 2 });
    otherPool = new Pool({ ...config, max: 2 });

    const generated = mocksEngine.generateTournamentRecord({
      nonRandom: 2202,
      tournamentAttributes: { tournamentId },
      participantsProfile: { participantsCount: 16 },
      drawProfiles: [{ drawSize: 8 }, { drawSize: 8 }],
    });
    template = generated.tournamentRecord;
    template.parentOrganisation = { organisationId: 'p-1' };
    [drawId] = generated.drawIds;
    matchUpId = drawOf(template).structures[0].matchUps.find((m: any) => m.roundNumber === 1).matchUpId;
  });

  afterEach(() => vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', ''));
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool?.end();
    await otherPool?.end();
    if (peer) {
      await peer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await peer.end();
    }
  });

  it('is off unless CFS_SHARD_CACHE_WRITE_PATH is exactly true: the locked read reuses nothing and keeps nothing', async () => {
    await prepare();
    for (const value of ['', 'yes', 'TRUE', '1']) {
      vi.stubEnv('CFS_SHARD_CACHE_WRITE_PATH', value);
      const storage = new PostgresTournamentStorage(pool);
      const cache: ShardBodyCache = (storage as any).shardCache;
      const reader = storage.readerForTournament(tournamentId)!;
      expect((await reader({ footprint: footprint() })).kind).toBe('partial'); // warm
      const result = await lockedRead(reader);
      expect(result.retainAfterSave).toBeUndefined();
      expect(cache.writePathCounters()).toMatchObject({ reads: 0, hits: 0, misses: 0 });
    }
  });

  it.each([
    ['a partial save by another process', 'save'],
    ['an SQL update of the draw row alone, which leaves the parent row as it was', 'sql-draw'],
    ['an SQL update of the participants row alone', 'sql-roster'],
  ] as const)('a body changed by %s between a cached read and the locked fetch is never used', async (_name, how) => {
    await prepare();
    const a = writer(true);
    expect((await a.reader({ footprint: footprint() })).kind).toBe('partial'); // A's cache is warm
    const cachedBefore = cachedTokens(a.cache);
    expect(cachedBefore).toEqual(await committedTokens());

    if (how === 'save') {
      const b = writer(false, otherPool);
      const read = await lockedRead(b.reader);
      drawOf(read.tournamentRecord).drawName = 'by B';
      const saved = await b.storage.saveTournamentFootprint({
        tournamentRecord: read.tournamentRecord,
        basis: basisOf(read),
      });
      expect(saved.success).toBe(true);
    } else if (how === 'sql-draw') {
      await peer.query(
        `UPDATE draw_definitions SET draw = jsonb_set(draw, '{drawName}', '"by B"') WHERE tournament_id=$1 AND draw_id=$2`,
        [tournamentId, drawId],
      );
    } else {
      await peer.query(
        `UPDATE tournament_rosters SET participants = jsonb_set(participants, '{0,participantName}', '"by B"') WHERE tournament_id=$1`,
        [tournamentId],
      );
    }
    const changed = how === 'sql-roster' ? 'roster' : 'draw';
    expect((await committedTokens())[changed]).not.toBe(cachedBefore[changed]);

    const before = a.cache.writePathCounters();
    const result = await lockedRead(a.reader);
    const after = a.cache.writePathCounters();
    // the unchanged parts were reused, the changed one was transferred
    expect(after.hits - before.hits).toBe(2);
    expect(after.misses - before.misses).toBe(1);
    if (changed === 'draw') expect(drawOf(result.tournamentRecord).drawName).toBe('by B');
    else expect(result.tournamentRecord.participants[0].participantName).toBe('by B');

    // and the save from that read keeps B's change
    drawOf(result.tournamentRecord).drawName =
      changed === 'draw' ? 'by B, then A' : drawOf(result.tournamentRecord).drawName;
    expect(
      (await a.storage.saveTournamentFootprint({ tournamentRecord: result.tournamentRecord, basis: basisOf(result) }))
        .success,
    ).toBe(true);
    const stored = await lockedRead(writer(false).reader);
    if (changed === 'draw') expect(drawOf(stored.tournamentRecord).drawName).toBe('by B, then A');
    else expect(stored.tournamentRecord.participants[0].participantName).toBe('by B');
  });

  it('a committed command keeps what it transferred, except the rows its save changed', async () => {
    await prepare();
    const a = writer(true);
    const receipts = new CommandReceipts(pool);
    const result: any = await receipts.execute(durable({ tournamentIds: [tournamentId] }), async () => {
      const read = await lockedRead(a.reader); // cold: every body transferred
      drawOf(read.tournamentRecord).drawName = 'committed';
      return a.storage.saveTournamentFootprint({ tournamentRecord: read.tournamentRecord, basis: basisOf(read) });
    });
    expect(result.success).toBe(true);
    expect(a.cache.writePathCounters()).toMatchObject({ reads: 1, hits: 0, misses: 3, retained: 2, skippedChanged: 1 });
    const committed = await committedTokens();
    expect(cachedTokens(a.cache)).toEqual({ shell: committed.shell, roster: committed.roster, draw: undefined });
  });

  it('a rolled-back command leaves no body in the cache (its control: the committed command above keeps them)', async () => {
    await prepare();
    const a = writer(true);
    const receipts = new CommandReceipts(pool);
    const before = await lockedRead(writer(false).reader);
    const result: any = await receipts.execute(durable({ tournamentIds: [tournamentId] }), async () => {
      const read = await lockedRead(a.reader);
      drawOf(read.tournamentRecord).drawName = 'rolled back';
      read.tournamentRecord.tournamentName = 'rolled back';
      const saved = await a.storage.saveTournamentFootprint({
        tournamentRecord: read.tournamentRecord,
        basis: basisOf(read),
      });
      expect(saved.success).toBe(true); // written inside the transaction
      return { error: 'refused after the save' };
    });
    expect(result.error).toBe('refused after the save');
    expect(a.cache.gauges().entries).toBe(0);
    expect(a.cache.writePathCounters()).toMatchObject({ reads: 1, retained: 0 });
    // nothing of it was stored
    expect((await lockedRead(writer(false).reader)).tournamentRecord).toEqual(before.tournamentRecord);
  });

  it('a transaction that has written gets no token from a locked read, so nothing uncommitted is kept even when its effects run after ROLLBACK', async () => {
    await prepare();
    const a = writer(true);
    const receipts = new CommandReceipts(pool);
    // transact(): a refused result rolls back, and the effects it registered still run.
    const result: any = await receipts.transact(async () => {
      const first = await lockedRead(a.reader);
      drawOf(first.tournamentRecord).drawName = 'uncommitted';
      expect(
        (
          await a.storage.saveTournamentFootprint({
            tournamentRecord: first.tournamentRecord,
            basis: basisOf(first),
          })
        ).success,
      ).toBe(true);
      // the transaction has written: this read sees its own uncommitted draw row
      const second = await lockedRead(a.reader);
      expect(drawOf(second.tournamentRecord).drawName).toBe('uncommitted');
      second.tournamentRecord.tournamentName = 'uncommitted too';
      expect(
        (
          await a.storage.saveTournamentFootprint({
            tournamentRecord: second.tournamentRecord,
            basis: basisOf(second),
          })
        ).success,
      ).toBe(true);
      return { error: 'refused' };
    });
    expect(result.error).toBe('refused');
    // only committed row versions are held: every token the cache has is a row's committed revision
    const committed = await committedTokens();
    const cached = cachedTokens(a.cache);
    expect(cached.roster).toBe(committed.roster);
    for (const part of ['shell', 'roster', 'draw'] as const)
      if (cached[part] !== undefined) expect(cached[part]).toBe(committed[part]);
    expect(a.cache.writePathCounters().misses).toBe(6); // both reads transferred everything
  });

  it('a mutation of the record a cached read handed over never reaches the cache', async () => {
    await prepare();
    const a = writer(true);
    expect((await a.reader({ footprint: footprint() })).kind).toBe('partial'); // warm
    const expected = (await lockedRead(writer(false).reader)).tournamentRecord;

    const first = await lockedRead(a.reader);
    expect(a.cache.writePathCounters()).toMatchObject({ hits: 3, misses: 0 });
    const record = first.tournamentRecord;
    record.tournamentName = 'mutated in place';
    record.participants[0].participantName = 'mutated in place';
    record.participants.push({ participantId: 'added-in-place' });
    const draw = drawOf(record);
    draw.drawName = 'mutated in place';
    draw.structures[0].matchUps.length = 0;

    const second = await lockedRead(a.reader);
    expect(a.cache.writePathCounters()).toMatchObject({ hits: 6, misses: 0 });
    expect(second.tournamentRecord).toEqual(expected);
    expect(second.tournamentRecord).not.toBe(record);
  });

  it('a quarantined tournament never uses it: the fence sends the mutation whole before any read (control: cleared, it does)', async () => {
    await prepare();
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    const a = writer(true);
    expect((await a.reader({ footprint: footprint() })).kind).toBe('partial'); // warm
    const methods = [
      {
        method: 'setMatchUpStatus',
        params: { drawId, matchUpId, outcome: { matchUpStatus: 'COMPLETED', winningSide: 1 } },
      },
    ];
    await peer.query('INSERT INTO shard_drift_quarantine (tournament_id, detected_by) VALUES ($1, $2)', [
      tournamentId,
      'write-path-test',
    ]);
    const fenced = await fetchPartialForMutation({ methods, tournamentIds: [tournamentId], storage: a.storage });
    expect(fenced).toBeUndefined();
    expect(a.cache.writePathCounters()).toMatchObject({ reads: 0, hits: 0, misses: 0 });

    await peer.query('UPDATE shard_drift_quarantine SET cleared_at = NOW(), cleared_by = $2 WHERE tournament_id = $1', [
      tournamentId,
      'write-path-test',
    ]);
    const partial = await fetchPartialForMutation({ methods, tournamentIds: [tournamentId], storage: a.storage });
    expect(partial?.basis.loadedFootprint.drawIds).toEqual([drawId]);
    expect(a.cache.writePathCounters()).toMatchObject({ reads: 1, hits: 3 });
  });
});
