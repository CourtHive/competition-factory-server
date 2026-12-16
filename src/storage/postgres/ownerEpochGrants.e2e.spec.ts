import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { CFS_PROCESS_ID } from 'src/common/processIdentity';
import { commandTransaction } from './commandTransaction';
import { getPostgresConfig } from './postgres.config';
import { readTournamentRows } from './tournamentRows';
import { mocksEngine } from 'competition-factory';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * OWNERSHIP GRANTS (CFS_OWNER_EPOCH_GRANTS; Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §5, R1) against a REAL Postgres.
 * Two storage stacks, each with its own pool, stand in for two CFS processes. With grants on, a process claims a
 * tournament on its first write and keeps the epoch; a process that was deposed is fenced on its next save, forgets
 * its grant, and claims again on the write after. The case the fence exists for: a stale whole-record save from a
 * deposed owner, which carries no revision check, can no longer overwrite the new owner's change.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- ownerEpochGrants
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')('ownership grants (real Postgres)', () => {
  const schema = 'owner_grants_' + randomUUID().replace(/-/g, '');
  const tournamentId = 'owner-grants';
  let peer: Pool, poolA: Pool, poolB: Pool;
  let a: PostgresTournamentStorage, b: PostgresTournamentStorage;
  let template: any, drawId: string;

  const drawIn = (record: any, id: string) =>
    (record?.events ?? []).flatMap((e: any) => e.drawDefinitions ?? []).find((d: any) => d.drawId === id);
  const renamed = (record: any, drawName: string) => {
    const copy = structuredClone(record);
    drawIn(copy, drawId).drawName = drawName;
    return copy;
  };
  async function stored() {
    const [row] = await readTournamentRows(peer, [tournamentId]);
    return row?.data;
  }
  const epochNow = async () =>
    Number(
      (await peer.query('SELECT owner_epoch FROM tournaments WHERE tournament_id = $1', [tournamentId])).rows[0]
        ?.owner_epoch,
    );

  const ownerNow = async () =>
    (await peer.query('SELECT owner_process FROM tournaments WHERE tournament_id = $1', [tournamentId])).rows[0]
      ?.owner_process;

  /** Fresh storage stacks: a CFS process starts with no grants. */
  function processes() {
    a = new PostgresTournamentStorage(poolA);
    b = new PostgresTournamentStorage(poolB);
  }
  async function prepare() {
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'false');
    await peer.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
    processes();
    expect((await a.saveTournamentRecord({ tournamentRecord: structuredClone(template) })).success).toBe(true);
    processes();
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
      '078-tournament-owner-process',
    ])
      await peer.query(await readFile(join(__dirname, 'migrations', `${name}.sql`), 'utf8'));
    poolA = new Pool({ ...config, max: 2 });
    poolB = new Pool({ ...config, max: 2 });
    const generated = mocksEngine.generateTournamentRecord({
      nonRandom: 4242,
      tournamentAttributes: { tournamentId },
      drawProfiles: [{ drawSize: 8 }],
    });
    template = generated.tournamentRecord;
    template.parentOrganisation = { organisationId: 'p-1' };
    drawId = generated.drawIds[0];
  });

  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await poolA?.end();
    await poolB?.end();
    if (peer) {
      await peer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await peer.end();
    }
  });

  it('off (the default): every save carries epoch 0 and nothing is claimed', async () => {
    await prepare();
    for (const storage of [a, b, a])
      expect((await storage.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'x') })).success).toBe(
        true,
      );
    expect(await epochNow()).toBe(0);
    expect(await ownerNow()).toBeNull();
  });

  it('on: the first write claims the tournament, and later writes keep that epoch', async () => {
    await prepare();
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
    expect((await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'first') })).success).toBe(true);
    expect(await epochNow()).toBe(1);
    // The claim records which process owns the tournament, for the router (migration 078).
    expect(await ownerNow()).toBe(CFS_PROCESS_ID);
    expect((await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'second') })).success).toBe(true);
    expect(await epochNow()).toBe(1);
  });

  it('a second process takes over: the first is fenced on its next save, then claims again on the write after', async () => {
    await prepare();
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
    expect((await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'by A') })).success).toBe(true);
    expect((await b.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'by B') })).success).toBe(true);
    expect(await epochNow()).toBe(2);

    expect(await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'A again') })).toMatchObject({
      fenced: true,
    });
    expect(drawIn(await stored(), drawId).drawName).toBe('by B');
    // A forgot its grant: its next write (a resend, from a fresh read) claims the tournament back.
    expect((await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'A again') })).success).toBe(true);
    expect(await epochNow()).toBe(3);
    expect(await b.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'B again') })).toMatchObject({
      fenced: true,
    });
  });

  it('a deposed process refuses a command that arrived before it was fenced, and claims for one that arrived after', async () => {
    await prepare();
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
    expect((await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'by A') })).success).toBe(true);
    // A command reaches A, then waits for the lock while B takes the tournament and A's save in hand is fenced.
    const queuedAtA = performance.now();
    expect(await b.claimTournaments([tournamentId], { receivedAt: performance.now() })).toEqual({});
    expect(await epochNow()).toBe(2);
    expect(await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'A stale') })).toMatchObject({
      fenced: true,
    });

    // The queued command is refused and claims nothing: B keeps the tournament.
    expect(await a.claimTournaments([tournamentId, tournamentId], { receivedAt: queuedAtA })).toEqual({
      refused: [tournamentId],
    });
    expect(await epochNow()).toBe(2);
    expect((await b.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'B keeps it') })).success).toBe(
      true,
    );

    // A command that reaches A after the fence was routed there under the current placement: it claims.
    expect(await a.claimTournaments([tournamentId], { receivedAt: performance.now() })).toEqual({});
    expect(await epochNow()).toBe(3);
  });

  it('without receivedAt (an admin move) or with grants off, a deposed process is never refused', async () => {
    await prepare();
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
    expect((await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'by A') })).success).toBe(true);
    const queuedAtA = performance.now();
    await b.claimTournaments([tournamentId]);
    expect(await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'A stale') })).toMatchObject({
      fenced: true,
    });
    expect(await a.claimTournaments([tournamentId])).toEqual({});
    expect(await epochNow()).toBe(3);

    // deposed again, then grants turned off: nothing is refused and nothing is claimed
    expect(await b.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'B again') })).toMatchObject({
      fenced: true,
    });
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'false');
    expect(await b.claimTournaments([tournamentId], { receivedAt: queuedAtA })).toEqual({});
  });

  it('a deposed owner’s stale whole-record save cannot overwrite the new owner’s change (control: grants off, it does)', async () => {
    for (const grants of [true, false]) {
      await prepare();
      vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', grants ? 'true' : 'false');
      // B owns the tournament and holds a whole record it read.
      expect((await b.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'B owned') })).success).toBe(
        true,
      );
      const staleAtB = structuredClone(await stored());
      // Routing moves the tournament to A, which writes.
      expect((await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'by A') })).success).toBe(true);
      // B saves the record it read before the move.
      const late: any = await b.saveTournamentRecord({ tournamentRecord: staleAtB });
      if (grants) {
        expect(late).toMatchObject({ fenced: true });
        expect(drawIn(await stored(), drawId).drawName).toBe('by A');
      } else {
        expect(late.success).toBe(true);
        expect(drawIn(await stored(), drawId).drawName).toBe('B owned'); // A's change is lost
      }
    }
  });

  it('the claim commits on its own: rolled back with a failed save, it still stands, so no second process shares it', async () => {
    await prepare();
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
    const client = await poolA.connect();
    try {
      await client.query('BEGIN');
      await commandTransaction.run({ pool: poolA, client, afterCommit: [] }, () =>
        a.saveTournamentRecord({ tournamentRecord: renamed(template, 'rolled back') }),
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(drawIn(await stored(), drawId).drawName).not.toBe('rolled back');
    expect(await epochNow()).toBe(1); // A's claim survived the rollback
    expect((await b.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'by B') })).success).toBe(true);
    expect(await epochNow()).toBe(2); // so B claims a higher epoch, never the same one
    expect(await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'A') })).toMatchObject({
      fenced: true,
    });
  });

  it('a tournament without a row is created at epoch 0, and its next write claims it', async () => {
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
    await peer.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
    processes();
    expect((await a.saveTournamentRecord({ tournamentRecord: structuredClone(template) })).success).toBe(true);
    expect(await epochNow()).toBe(0);
    expect((await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'next') })).success).toBe(true);
    expect(await epochNow()).toBe(1);
  });

  it('an explicit ownerEpoch is used as given, claiming nothing', async () => {
    await prepare();
    vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
    await peer.query('UPDATE tournaments SET owner_epoch = 7 WHERE tournament_id = $1', [tournamentId]);
    expect(
      (await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'explicit'), ownerEpoch: 7 })).success,
    ).toBe(true);
    expect(await epochNow()).toBe(7);
    expect(
      await a.saveTournamentRecord({ tournamentRecord: renamed(await stored(), 'too low'), ownerEpoch: 6 }),
    ).toMatchObject({ fenced: true });
  });
});
