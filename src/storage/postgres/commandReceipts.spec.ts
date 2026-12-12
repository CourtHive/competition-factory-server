import { scoreCommand, setMatchUpStatus } from 'src/modules/factory/functions/private/setMatchUpStatus';
import { executionQueue } from 'src/modules/factory/functions/private/executionQueue';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { commandFingerprint, CommandReceipts } from './commandReceipts';
import { PostgresProviderStorage } from './postgres-provider.storage';
import { mocksEngine, tournamentEngine } from 'competition-factory';
import { afterCommandCommit } from './commandTransaction';
import { getPostgresConfig } from './postgres.config';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';
import { defined } from '../../tests/helpers/defined';

// Real Postgres in an isolated schema: shared-suite teardown cannot erase these records.
describe('durable command atomic commit and recovery', () => {
  const schema = `command_test_${randomUUID().replace(/-/g, '')}`;
  let admin: Pool;
  let pool: Pool;
  let storage: PostgresTournamentStorage;
  let receipts: CommandReceipts;
  const payload = (id = randomUUID(), actor = 'actor-a') => ({
    commandId: id,
    commandActor: actor,
    commandFingerprint: commandFingerprint({ tournamentIds: ['t1'], methods: [{ method: 'increment' }] }),
  });
  beforeAll(async () => {
    // Its schema has no shard tables, so no tournament here can be read from shards, whatever the run's
    // test-mode settings ask for (CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=*).
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'false');
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'false');
    admin = new Pool(getPostgresConfig());
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ ...getPostgresConfig(), options: `-c search_path=${schema}` });
    for (const file of [
      '001-initial-schema.sql',
      '042-add-tournament-owner-epoch.sql',
      '054-command-receipts.sql',
      '061-tournament-storage-layout.sql',
      '062-tournament-shards.sql',
      '067-shard-cache-revisions.sql',
      '068-shards-are-the-record.sql',
      '071-shard-participants-row.sql',
    ]) {
      await pool.query(await readFile(join(__dirname, 'migrations', file), 'utf8'));
    }
    storage = new PostgresTournamentStorage(pool);
    receipts = new CommandReceipts(pool);
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE tournaments, command_receipts');
    await storage.saveTournamentRecord({ tournamentRecord: { tournamentId: 't1', count: 0 } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });
  const count = async () => (await storage.findTournamentRecord({ tournamentId: 't1' })).tournamentRecord.count;
  const increment = async () => {
    const { tournamentRecord } = await storage.findTournamentRecord({ tournamentId: 't1' });
    tournamentRecord.count++;
    const saved: any = await storage.saveTournamentRecord({ tournamentRecord });
    return {
      success: saved.success,
      appliedMethods: [{ method: 'canonical', params: { count: tournamentRecord.count } }],
    };
  };
  // C1 (statuses/2026-10-16-durable-outbox-recovery-review.md): a durable command holds ONE pool connection for its whole
  // transaction. A storage call inside it that asks the pool for a SECOND connection deadlocks a full pool: ten
  // concurrent commands each hold one and wait forever for another. The calendar update reads the provider inside the
  // transaction. With a one-connection pool, a second acquire times out instead of passing.
  it('never takes a second pool connection inside a durable command (provider read)', async () => {
    const single = new Pool({
      ...getPostgresConfig(),
      options: `-c search_path=${schema}`,
      max: 1,
      connectionTimeoutMillis: 2000,
    });
    try {
      const providers = new PostgresProviderStorage(single as any);
      const result = await new CommandReceipts(single as any).execute(payload(), async () => {
        await providers.getProvider('p-1');
        return { success: true };
      });
      expect(result.success).toBe(true);
    } finally {
      await single.end();
    }
  });

  it('recovers the original canonical answer after a lost response and a new service instance', async () => {
    const command = payload();
    const first = await receipts.execute(command, increment); // answer is lost
    const answer = await new CommandReceipts(pool).execute(command, increment);
    expect(answer).toEqual({ ...first, deduplicated: true });
    expect(await count()).toBe(1);
  });
  it('serializes duplicate commands across concurrent connections', async () => {
    const command = payload();
    const results = await Promise.all([
      receipts.execute(command, increment),
      new CommandReceipts(pool).execute(command, increment),
    ]);
    expect(results.filter((result) => result.deduplicated)).toHaveLength(1);
    expect(await count()).toBe(1);
  });
  it('rolls back both a written record and receipt when a process dies before completion', async () => {
    const command = payload();
    await expect(
      receipts.execute(command, async () => {
        await increment();
        throw new Error('simulated crash before commit');
      }),
    ).rejects.toThrow('simulated crash');
    expect(await count()).toBe(0);
    expect((await pool.query('SELECT * FROM command_receipts')).rows).toHaveLength(0);
    await receipts.execute(command, increment);
    expect(await count()).toBe(1);
  });
  it('rolls back partial writes and deferred effects on an unsuccessful queue', async () => {
    const effect = vi.fn(async () => {});
    await receipts.execute(payload(), async () => {
      await increment();
      await afterCommandCommit(effect);
      return { error: 'refused' };
    });
    expect(await count()).toBe(0);
    expect(effect).not.toHaveBeenCalled();
  });
  it('rejects reuse for changed intent, and scopes keys to the authenticated actor', async () => {
    const command = payload();
    await receipts.execute(command, increment);
    await expect(receipts.execute({ ...command, commandFingerprint: 'f'.repeat(64) }, increment)).rejects.toThrow(
      'different intent',
    );
    await receipts.execute({ ...command, commandActor: 'actor-b' }, increment);
    expect(await count()).toBe(2);
  });
  it('runs external effects only after the receipt and record are committed, once', async () => {
    const command = payload();
    const effect = vi.fn(async () => {
      expect(await count()).toBe(1);
      expect((await pool.query('SELECT * FROM command_receipts')).rows).toHaveLength(1);
    });
    const apply = async () => {
      const result = await increment();
      await afterCommandCommit(effect);
      return result;
    };
    await receipts.execute(command, apply);
    await receipts.execute(command, apply);
    expect(effect).toHaveBeenCalledTimes(1);
  });
  it('answers a committed command as committed when a post-commit effect fails, and runs the rest', async () => {
    const later = vi.fn(async () => {});
    const result = await receipts.execute(payload(), async () => {
      const applied = await increment();
      await afterCommandCommit(async () => {
        throw new Error('effect failed');
      });
      await afterCommandCommit(later);
      return applied;
    });
    expect(result.success).toBe(true);
    expect(later).toHaveBeenCalledTimes(1);
    expect(await count()).toBe(1);
  });
  it('refuses missing actor or invalid keys before applying anything', async () => {
    const apply = vi.fn(increment);
    await expect(receipts.execute({ ...payload(), commandActor: '' }, apply)).rejects.toThrow('Invalid durable');
    await expect(receipts.execute({ ...payload(), commandId: '../bad' }, apply)).rejects.toThrow('Invalid durable');
    expect(apply).not.toHaveBeenCalled();
  });
  it('hashes the same intent independent of transport metadata and object key order', () => {
    const a = { tournamentIds: ['t1'], methods: [{ method: 'm', params: { x: 1, y: 2 } }], ackId: 'a' };
    const b = { methods: [{ params: { y: 2, x: 1 }, method: 'm' }], tournamentIds: ['t1'], ackId: 'b' };
    expect(commandFingerprint(a)).toBe(commandFingerprint(b));
  });
  it('rolls back the record when writing its receipt fails', async () => {
    const command = payload();
    await pool.query('ALTER TABLE command_receipts ADD CONSTRAINT reject_receipt CHECK (false) NOT VALID');
    try {
      await expect(receipts.execute(command, increment)).rejects.toThrow();
      expect(await count()).toBe(0);
    } finally {
      await pool.query('ALTER TABLE command_receipts DROP CONSTRAINT reject_receipt');
    }
    await receipts.execute(command, increment);
    expect(await count()).toBe(1);
  });
  it('recovers a commit whose database reply was lost, without applying again', async () => {
    const command = payload();
    const original = pool.connect.bind(pool);
    const spy = vi.spyOn(pool, 'connect').mockImplementationOnce((async () => {
      const client = await original();
      return new Proxy(client, {
        get(target, key) {
          if (key === 'query')
            return async (sql: string, values?: any[]) => {
              const result = await target.query(sql, values);
              if (sql === 'COMMIT') throw new Error('commit reply lost');
              return result;
            };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as any);
    try {
      await expect(receipts.execute(command, increment)).rejects.toThrow('commit reply lost');
    } finally {
      spy.mockRestore();
    }
    const answer = await new CommandReceipts(pool).execute(command, increment);
    expect(answer.deduplicated).toBe(true);
    expect(await count()).toBe(1);
  });
  it('wires the real factory queue through atomic receipts, rather than only deduplicating a test callback', async () => {
    const methods = [{ method: 'setTournamentName', params: { tournamentName: 'After' } }];
    const command = { ...payload(), tournamentIds: ['t1'], methods, rollbackOnError: true };
    command.commandFingerprint = commandFingerprint(command);
    const save = vi.spyOn(storage, 'saveTournamentRecords');
    try {
      const first = await executionQueue(structuredClone(command), { commandReceipts: receipts }, storage as any);
      const replay = await executionQueue(structuredClone(command), { commandReceipts: receipts }, storage as any);
      expect(first.success).toBe(true);
      expect(first.durableReceipt).toBe(true);
      expect(replay.deduplicated).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect((await storage.findTournamentRecord({ tournamentId: 't1' })).tournamentRecord.tournamentName).toBe(
        'After',
      );
    } finally {
      save.mockRestore();
    }
  });
  // POST /factory/score used to drop commandId, so an integrator resending after a lost answer scored twice. Its body
  // is the legacy `{ params }` wrapper IONSport sends, the command fields beside it; the fingerprint is computed as the
  // controller computes it. The resend carries a different ackId: transport metadata must not change the intent.
  describe('score submissions', () => {
    const scoreBody = (tournamentId: string, drawId: string, matchUpId: string, side1Score: number) => ({
      commandId: 'score-command-1',
      commandUser: 'provisioner@test',
      params: {
        tournamentId,
        drawId,
        matchUpId,
        outcome: {
          score: { sets: [{ setNumber: 1, side1Score, side2Score: 2, winningSide: 1 }] },
          matchUpFormat: 'SET1-S:6/TB7',
          matchUpStatus: 'COMPLETED',
          winningSide: 1,
        },
      },
    });
    const stamp = (body: any, ackId: string) => ({
      ...body,
      ackId,
      source: 'api',
      commandActor: 'provisioner:test',
      commandFingerprint: commandFingerprint(scoreCommand(body)),
    });
    let ids: { tournamentId: string; drawId: string; matchUpId: string };

    beforeEach(async () => {
      const {
        tournamentRecord,
        drawIds: [drawId],
      } = mocksEngine.generateTournamentRecord({ drawProfiles: [{ drawSize: 4, matchUpFormat: 'SET1-S:6/TB7' }] });
      await storage.saveTournamentRecord({ tournamentRecord });
      const { matchUps } = tournamentEngine.setState(tournamentRecord).allTournamentMatchUps({ inContext: true });
      const ready = defined(
        defined(matchUps, 'matchUps').find((m: any) => m.readyToScore),
        'a matchUp ready to score',
      );
      ids = { tournamentId: tournamentRecord.tournamentId, drawId, matchUpId: ready.matchUpId };
    });
    const storedMatchUp = async () => {
      const { tournamentRecord } = await storage.findTournamentRecord({ tournamentId: ids.tournamentId });
      const { matchUps } = tournamentEngine.setState(tournamentRecord).allTournamentMatchUps({
        matchUpFilters: { matchUpIds: [ids.matchUpId] },
      });
      return defined(matchUps, 'matchUps')[0];
    };

    it('answers a resent score from its receipt instead of scoring it again', async () => {
      const body = scoreBody(ids.tournamentId, ids.drawId, ids.matchUpId, 6);
      const save = vi.spyOn(storage, 'saveTournamentRecords');
      try {
        const first = await setMatchUpStatus(stamp(body, 'ack-1'), { commandReceipts: receipts }, storage as any);
        const resend = await setMatchUpStatus(stamp(body, 'ack-2'), { commandReceipts: receipts }, storage as any);
        expect(first.success).toBe(true);
        expect(first.durableReceipt).toBe(true);
        expect(resend.deduplicated).toBe(true);
        expect(save).toHaveBeenCalledTimes(1);
        expect((await storedMatchUp()).winningSide).toBe(1);
      } finally {
        save.mockRestore();
      }
    });

    it('refuses the same commandId carrying a different score', async () => {
      await setMatchUpStatus(
        stamp(scoreBody(ids.tournamentId, ids.drawId, ids.matchUpId, 6), 'ack-1'),
        {
          commandReceipts: receipts,
        },
        storage as any,
      );
      const changed = stamp(scoreBody(ids.tournamentId, ids.drawId, ids.matchUpId, 7), 'ack-2');
      await expect(setMatchUpStatus(changed, { commandReceipts: receipts }, storage as any)).rejects.toThrow(
        'Command ID reused for different intent',
      );
      expect(defined(defined((await storedMatchUp()).score, 'score').sets, 'sets')[0].side1Score).toBe(6);
    });
  });
  it('rolls back all linked records when one save is fenced', async () => {
    await storage.saveTournamentRecord({ tournamentRecord: { tournamentId: 't2', count: 0 }, ownerEpoch: 10 });
    const result = await receipts.execute(payload(), () =>
      storage.saveTournamentRecords({
        tournamentRecords: { t1: { tournamentId: 't1', count: 99 }, t2: { tournamentId: 't2', count: 99 } },
      }),
    );
    expect(result.fenced).toBe(true);
    expect(await count()).toBe(0);
    expect((await pool.query('SELECT * FROM command_receipts')).rows).toHaveLength(0);
  });
});
