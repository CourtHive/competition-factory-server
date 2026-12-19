import { partialShardMutationStats, resetPartialShardMutationStats } from '../factory/helpers/executionQueuePartial';
import { PostgresProjectionOutboxStorage } from 'src/storage/postgres/postgres-projection-outbox.storage';
import { PostgresParticipationStorage } from 'src/storage/postgres/postgres-participation.storage';
import { PostgresTournamentStorage } from 'src/storage/postgres/postgres-tournament.storage';
import { commandFingerprint, CommandReceipts } from 'src/storage/postgres/commandReceipts';
import { PostgresCalendarStorage } from 'src/storage/postgres/postgres-calendar.storage';
import { PostgresProviderStorage } from 'src/storage/postgres/postgres-provider.storage';
import { SHARD_DRIFT_ALERT_CONTEXT, ShardDriftSentinel } from './shard-drift.sentinel';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { executionQueue } from '../factory/functions/private/executionQueue';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { mocksEngine, tournamentEngine } from 'competition-factory';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * DRIFT SENTINEL against a REAL Postgres (Mentat planning/CFS_HIVE_SCALE_PROGRAM.md, item 1.4; migration 081). Exit
 * evidence: a planted drift is found, alerted and fenced.
 *
 *   - drift planted in the shell, the participants row and a draw is each found by a tick, quarantined once, and
 *     alerted once through the alert transport (the Nest logger's ERROR, which the production Ntfy-Watcher posts),
 *     mocked at that boundary;
 *   - while quarantined, a mutation that would be partial loads and saves the whole record instead (the fence);
 *   - the operator's clear is refused while the tournament still drifts, and once it is repaired and cleared, the same
 *     mutation is partial again;
 *   - one tick at a time across processes (the advisory lock, and the shared last-tick time), bounded batches, and a
 *     walk that resumes where the last tick left it.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- shardDriftSentinel
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')('shard drift sentinel (real Postgres)', () => {
  const schema = 'shard_drift_' + randomUUID().replace(/-/g, '');
  const tournamentId = 'drift-sentinel';
  const migrations = join(__dirname, '../../storage/postgres/migrations');
  let pool: Pool, peer: Pool;
  let storage: PostgresTournamentStorage, facade: TournamentStorageService;
  let commandReceipts: CommandReceipts, projectionOutbox: PostgresProjectionOutboxStorage;
  let template: any, drawId: string, otherDrawId: string, matchUpId: string;

  const migration = (name: string) => readFile(join(migrations, `${name}.sql`), 'utf8');
  const SCHEMA_MIGRATIONS = [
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
    '079-tournament-updated-at-advances',
  ];

  const scoreFor = (winningSide: 1 | 2) => ({
    method: 'setMatchUpStatus',
    params: {
      matchUpId,
      outcome: {
        winningSide,
        matchUpStatus: 'COMPLETED',
        sets: [
          {
            setNumber: 1,
            side1Score: winningSide === 1 ? 6 : 0,
            side2Score: winningSide === 1 ? 0 : 6,
            winningSide,
          },
        ],
      },
    },
  });
  const score = () => scoreFor(1);
  function command(methods: any[]) {
    const intent = { tournamentIds: [tournamentId], methods, rollbackOnError: true };
    return {
      ...intent,
      commandId: randomUUID(),
      commandActor: 'drift-test',
      commandFingerprint: commandFingerprint(intent),
    };
  }
  const execute = (payload: any) => executionQueue(payload, { commandReceipts, projectionOutbox }, facade);

  function configure() {
    storage = new PostgresTournamentStorage(pool);
    facade = new TournamentStorageService(
      storage,
      new PostgresProviderStorage(pool),
      new PostgresCalendarStorage(pool),
      projectionOutbox,
      new PostgresParticipationStorage(pool),
    );
  }

  async function shard(record: any) {
    await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [record.tournamentId]);
    expect((await storage.saveTournamentRecord({ tournamentRecord: structuredClone(record) })).success).toBe(true);
    await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [record.tournamentId]);
  }

  async function prepare() {
    await peer.query('TRUNCATE shard_drift_quarantine');
    await peer.query("UPDATE shard_drift_sentinel_state SET cursor = '', last_tick_at = NULL");
    await peer.query('TRUNCATE projection_queue, command_receipts, participation_index');
    await shard(template);
    resetPartialShardMutationStats();
  }

  /** The transport, mocked at its boundary: every ERROR the Nest logger is asked to write, with its context. */
  function alerts() {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    return () =>
      error.mock.calls
        .map((args, index) => ({ message: String(args[0]), context: (error.mock.contexts[index] as any)?.context }))
        .filter(({ context }) => context === SHARD_DRIFT_ALERT_CONTEXT);
  }

  const sentinel = () => new ShardDriftSentinel(peer);
  const drifting = async () =>
    (await peer.query('SELECT tournament_id FROM tournament_shard_drift WHERE tournament_id = $1', [tournamentId]))
      .rows;
  const drawIds = async () =>
    (await peer.query('SELECT draw_id FROM draw_definitions WHERE tournament_id = $1', [tournamentId])).rows.map(
      (row) => row.draw_id,
    );
  const open = async () =>
    (await peer.query('SELECT tournament_id, seen_count, detail FROM shard_drift_quarantine WHERE cleared_at IS NULL'))
      .rows;

  beforeAll(async () => {
    const config = { ...getPostgresConfig(), options: `-c search_path=${schema}` };
    peer = new Pool(config);
    await peer.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ ...config, max: 1, connectionTimeoutMillis: 2000 });
    for (const name of SCHEMA_MIGRATIONS) await pool.query(await migration(name));
    await pool.query(await readFile(join(__dirname, '../../scripts/sharding/enable-record-sharding.sql'), 'utf8'));
    await pool.query(await migration('081-shard-drift-quarantine'));
    vi.stubEnv('PROJECTION_OUTBOX_ENABLED', 'true');
    vi.stubEnv('SHARD_SHADOW_SAMPLE_RATE', '0');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', tournamentId);
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    vi.stubEnv('CFS_SHARD_DRIFT_SENTINEL_MS', '');
    vi.stubEnv('CFS_SHARD_DRIFT_SENTINEL_BATCH', '');
    projectionOutbox = new PostgresProjectionOutboxStorage(pool);
    commandReceipts = new CommandReceipts(pool);
    configure();

    const generated = mocksEngine.generateTournamentRecord({
      nonRandom: 4891,
      tournamentAttributes: { tournamentId },
      participantsProfile: { participantsCount: 24, scaledParticipantsCount: 24 },
      drawProfiles: [{ drawSize: 8 }, { drawSize: 8 }],
    });
    template = generated.tournamentRecord;
    template.parentOrganisation = { organisationId: 'p-1' };
    await pool.query(
      "INSERT INTO providers(provider_id,organisation_abbreviation,organisation_name,data) VALUES ('p-1','P1','Provider','{}')",
    );
    [drawId, otherDrawId] = generated.drawIds;
    const draw = template.events.flatMap((e) => e.drawDefinitions).find((d) => d.drawId === drawId);
    matchUpId = draw.structures[0].matchUps.find((m) => m.roundNumber === 1).matchUpId;
    tournamentEngine.setClock('2026-11-23T12:00:00Z');
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    tournamentEngine.setClock();
    vi.unstubAllEnvs();
    await pool?.end();
    if (peer) {
      try {
        await peer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await peer.end();
      }
    }
  });

  it('081 is idempotent, and refuses a database without the drift view it builds on', async () => {
    await pool.query(await migration('081-shard-drift-quarantine'));
    const bare = 'shard_drift_bare_' + randomUUID().replace(/-/g, '');
    const client = await peer.connect();
    try {
      await client.query(`CREATE SCHEMA ${bare}`);
      await client.query(`SET search_path = ${bare}`);
      await client.query(await migration('001-initial-schema'));
      await expect(client.query(await migration('081-shard-drift-quarantine'))).rejects.toThrow(
        /081: shard drift quarantine needs tournament_shard_drift, tournament_storage_layout/,
      );
    } finally {
      await client.query(`SET search_path = ${schema}`);
      await client.query(`DROP SCHEMA IF EXISTS ${bare} CASCADE`);
      client.release();
    }
  });

  const plants: [string, string, Record<string, any>][] = [
    [
      'the shell',
      // the shell loses its `participants: []`, so a participants row exists that the shell does not call for
      "UPDATE tournament_shells SET shell = shell - 'participants' WHERE tournament_id = $1",
      { record: 'shards', shell: true, participants: false, draws: [] },
    ],
    [
      'the participants row',
      'DELETE FROM tournament_rosters WHERE tournament_id = $1',
      { record: 'shards', shell: true, participants: false, draws: [] },
    ],
    [
      'a draw',
      `UPDATE draw_definitions SET draw = draw || '{"drawId": "planted"}' WHERE tournament_id = $1 AND draw_id = $2`,
      { record: 'shards', shell: true, participants: true, draws: ['OTHER'] },
    ],
  ];

  it.each(plants)('drift planted in %s is found, quarantined and alerted once', async (_, tamper, detail) => {
    await prepare();
    const logged = alerts();
    const watch = sentinel();

    expect(await watch.tick()).toMatchObject({ ran: true, checked: 1, drifted: [], quarantined: [], alerted: [] });
    expect(await open()).toEqual([]);

    await peer.query(tamper, tamper.includes('$2') ? [tournamentId, otherDrawId] : [tournamentId]);
    expect(await watch.tick()).toMatchObject({
      ran: true,
      checked: 1,
      drifted: [tournamentId],
      quarantined: [tournamentId],
      alerted: [tournamentId],
    });
    const expected = { ...detail, draws: detail.draws.map((id: string) => (id === 'OTHER' ? otherDrawId : id)) };
    expect(await open()).toEqual([
      { tournament_id: tournamentId, seen_count: 1, detail: { ...expected, layout: 'sharded' } },
    ]);
    expect(logged()).toEqual([
      {
        message: expect.stringContaining(`SHARD DRIFT in tournament ${tournamentId}`),
        context: SHARD_DRIFT_ALERT_CONTEXT,
      },
    ]);
    // not the engine-rejection shape the watcher demotes (a lone identifier, a colon, a space)
    expect(logged()[0].message).not.toMatch(/^[a-zA-Z]\w*: \S/);

    // found again, counted again, but not alerted again
    expect(await watch.tick()).toMatchObject({ ran: true, drifted: [tournamentId], quarantined: [], alerted: [] });
    expect((await open())[0].seen_count).toBe(2);
    expect(logged()).toHaveLength(1);
    expect(watch.status()).toMatchObject({ ticks: 3, checked: 3, driftFound: 2, quarantined: 1, alerted: 1 });
  });

  it('a quarantined tournament takes no partial save until it is repaired and cleared', async () => {
    await prepare();
    alerts();
    const watch = sentinel();

    // the control first: the same score, not quarantined, is partial
    const fetch = vi.spyOn(facade, 'fetchTournamentRecords');
    const partialSave = vi.spyOn(storage, 'saveTournamentFootprint');
    expect(await execute(command([score()]))).toMatchObject({ success: true });
    expect(partialShardMutationStats()).toMatchObject({ partial: 1, saved: 1, refused: 0, failed: 0, quarantined: 0 });
    expect(fetch).not.toHaveBeenCalled();
    expect(partialSave).toHaveBeenCalledOnce();

    // drift in the draw the score does not touch
    await prepare();
    await peer.query(
      `UPDATE draw_definitions SET draw = draw || '{"drawId": "planted"}' WHERE tournament_id = $1 AND draw_id = $2`,
      [tournamentId, otherDrawId],
    );
    expect((await watch.tick()).quarantined).toEqual([tournamentId]);
    // the clear is refused while the drift view still finds it
    expect(await watch.clear(tournamentId, 'operator@example.test')).toBe('still-drifting');

    // fenced: no partial read is made, and the whole record is loaded and saved
    fetch.mockClear();
    partialSave.mockClear();
    expect(await execute(command([scoreFor(2)]))).toMatchObject({ success: true });
    expect(partialShardMutationStats()).toMatchObject({ partial: 0, saved: 0, quarantined: 1 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(partialSave).not.toHaveBeenCalled();

    // The whole save wrote every row from the record the server read, and that record carried the planted drawId: the
    // rows agree again, under the planted id. A whole save makes the rows consistent; it does not make them right.
    // That is why the quarantine stays open until an operator has looked, whatever the drift view now says.
    expect(await drifting()).toEqual([]);
    expect(await drawIds()).toContain('planted');
    expect(await drawIds()).not.toContain(otherDrawId);
    expect(await open()).toHaveLength(1);
    expect(await execute(command([scoreFor(1)]))).toMatchObject({ success: true });
    expect(partialShardMutationStats()).toMatchObject({ partial: 0, quarantined: 2 });
    expect(partialSave).not.toHaveBeenCalled();

    // the operator's clear: named, once, and kept as history
    await expect(watch.clear(tournamentId, '')).rejects.toThrow(/name who clears it/);
    expect(await watch.clear(tournamentId, 'operator@example.test')).toBe('cleared');
    expect(await watch.clear(tournamentId, 'operator@example.test')).toBe('not-quarantined');
    const { rows: history } = await peer.query(
      'SELECT cleared_by, cleared_at FROM shard_drift_quarantine WHERE tournament_id = $1',
      [tournamentId],
    );
    expect(history).toEqual([{ cleared_by: 'operator@example.test', cleared_at: expect.any(Date) }]);

    // cleared: partial again
    resetPartialShardMutationStats();
    fetch.mockClear();
    partialSave.mockClear();
    expect(await execute(command([scoreFor(2)]))).toMatchObject({ success: true });
    expect(partialShardMutationStats()).toMatchObject({ partial: 1, quarantined: 0 });
    expect(fetch).not.toHaveBeenCalled();
    expect(partialSave).toHaveBeenCalledOnce();
  });

  it('a quarantine lookup that fails takes the whole-record path', async () => {
    await prepare();
    vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(storage, 'shardDriftQuarantined').mockRejectedValue(new Error('connection lost'));
    const fetch = vi.spyOn(facade, 'fetchTournamentRecords');
    expect(await execute(command([score()]))).toMatchObject({ success: true });
    expect(partialShardMutationStats()).toMatchObject({ partial: 0, quarantined: 1 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('a lookup that fails inside the command transaction leaves it usable, and a database without 081 fences nothing', async () => {
    await prepare();
    vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const fetch = vi.spyOn(facade, 'fetchTournamentRecords');
    try {
      // the lookup raises: counted as quarantined, and the whole-record read that follows runs in the same transaction
      await peer.query(
        `CREATE OR REPLACE FUNCTION shard_drift_quarantined(p_tournament_id TEXT) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'planted lookup failure'; END $$`,
      );
      expect(await execute(command([scoreFor(2)]))).toMatchObject({ success: true, durableReceipt: true });
      expect(partialShardMutationStats()).toMatchObject({ partial: 0, quarantined: 1 });
      expect(fetch).toHaveBeenCalledOnce();

      // the function absent, as on a database 081 has not reached: no quarantine can exist, so the save is partial
      await peer.query('DROP FUNCTION shard_drift_quarantined(text)');
      resetPartialShardMutationStats();
      fetch.mockClear();
      expect(await execute(command([scoreFor(1)]))).toMatchObject({ success: true, durableReceipt: true });
      expect(partialShardMutationStats()).toMatchObject({ partial: 1, quarantined: 0 });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await peer.query(await migration('081-shard-drift-quarantine'));
    }
  });

  it('a quarantine an operator writes by hand is fenced and alerted on the next tick', async () => {
    await prepare();
    const logged = alerts();
    await peer.query("INSERT INTO shard_drift_quarantine (tournament_id, detected_by) VALUES ($1, 'operator')", [
      tournamentId,
    ]);
    expect(await storage.shardDriftQuarantined(tournamentId)).toBe(true);
    expect(await sentinel().tick()).toMatchObject({ ran: true, drifted: [], alerted: [tournamentId] });
    expect(logged()).toHaveLength(1);
  });

  describe('across processes, in batches', () => {
    const ids = ['walk-a', 'walk-b', 'walk-c', 'walk-d', 'walk-e'];

    beforeAll(async () => {
      await peer.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
      for (const id of ids)
        await shard(
          mocksEngine.generateTournamentRecord({
            tournamentAttributes: { tournamentId: id },
            participantsProfile: { participantsCount: 4 },
            drawProfiles: [{ drawSize: 4 }],
          }).tournamentRecord,
        );
      // a document tournament is never a candidate
      await storage.saveTournamentRecord({
        tournamentRecord: mocksEngine.generateTournamentRecord({ tournamentAttributes: { tournamentId: 'walk-doc' } })
          .tournamentRecord,
      });
    });
    afterEach(() => {
      vi.stubEnv('CFS_SHARD_DRIFT_SENTINEL_MS', '');
      vi.stubEnv('CFS_SHARD_DRIFT_SENTINEL_BATCH', '');
    });
    beforeEach(async () => {
      await peer.query('TRUNCATE shard_drift_quarantine');
      await peer.query("UPDATE shard_drift_sentinel_state SET cursor = '', last_tick_at = NULL");
    });

    it('walks the sharded tournaments a batch at a tick, wraps, and finds drift wherever it is', async () => {
      vi.stubEnv('CFS_SHARD_DRIFT_SENTINEL_BATCH', '2');
      alerts();
      await peer.query('DELETE FROM tournament_rosters WHERE tournament_id = $1', ['walk-d']);
      const watch = sentinel();
      const ticks: any[] = [];
      for (let i = 0; i < 4; i++) ticks.push(await watch.tick());
      expect(ticks.map(({ checked, drifted, wrapped }) => ({ checked, drifted, wrapped }))).toEqual([
        { checked: 2, drifted: [], wrapped: false },
        { checked: 2, drifted: ['walk-d'], wrapped: false },
        { checked: 1, drifted: [], wrapped: true },
        { checked: 2, drifted: [], wrapped: false },
      ]);
      expect((await open()).map((row) => row.tournament_id)).toEqual(['walk-d']);
      const [state] = (await peer.query('SELECT cursor, pass_checked, pass_drifted FROM shard_drift_sentinel_state'))
        .rows;
      expect(state).toMatchObject({ cursor: 'walk-b', pass_checked: 2, pass_drifted: 0 });
    });

    it('one tick at a time: a tick another process holds is skipped, and so is one an interval has not passed for', async () => {
      vi.stubEnv('CFS_SHARD_DRIFT_SENTINEL_MS', '60000');
      const first = sentinel();
      const second = new ShardDriftSentinel(pool);

      // another process mid-tick holds the lock
      const holder = await peer.connect();
      try {
        await holder.query('BEGIN');
        await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('courthive:shard-drift-sentinel', 0))");
        expect(await first.tick()).toEqual({ ran: false, skipped: 'lock-held' });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }

      expect(await first.tick()).toMatchObject({ ran: true, checked: 5 });
      // the other process's timer fires moments later: the shared state says a tick just ran
      expect(await second.tick()).toEqual({ ran: false, skipped: 'recent' });
      // an operator's tick runs regardless, and resumes the shared walk (wrapped above, so from the start)
      expect(await second.tick({ force: true })).toMatchObject({ ran: true, checked: 5 });
      expect(first.status()).toMatchObject({ skippedLockHeld: 1, ticks: 1 });
      expect(second.status()).toMatchObject({ skippedRecent: 1, ticks: 1 });
    });

    it("narrows the drift view to the batch: the tick's predicate reaches the tournaments scan", async () => {
      const client = await peer.connect();
      try {
        await client.query('BEGIN');
        // with the tables this small the planner would scan them anyway; forbid that to see where the predicate goes
        await client.query('SET LOCAL enable_seqscan = off');
        const { rows } = await client.query(
          'EXPLAIN SELECT tournament_id FROM tournament_shard_drift WHERE tournament_id = ANY($1::text[]) ORDER BY 1',
          [['walk-a', 'walk-b']],
        );
        const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
        expect(plan).toMatch(/Index Scan (using |on )tournaments_pkey[^\n]*\n\s+Index Cond: \(tournament_id = ANY/);
        expect(plan).not.toMatch(/Seq Scan on tournaments\b/);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('is off by default: no timer, and status says so', () => {
      const watch = sentinel();
      watch.onApplicationBootstrap();
      expect(watch.status()).toMatchObject({ enabled: false, intervalMs: 0, timerRunning: false });
    });
  });
});
