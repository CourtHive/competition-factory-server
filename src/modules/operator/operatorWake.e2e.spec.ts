import { PostgresProjectionOutboxStorage } from 'src/storage/postgres/postgres-projection-outbox.storage';
import { PostgresUserProviderStorage } from 'src/storage/postgres/postgres-user-provider.storage';
import { PostgresAssignmentStorage } from 'src/storage/postgres/postgres-assignment.storage';
import { PostgresGrantStorage } from 'src/storage/postgres/postgres-grant.storage';
import { commandTransaction } from 'src/storage/postgres/commandTransaction';
import { joinOperatorRoom } from '../messaging/realtime/operatorChanges';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { OperatorScorers } from 'src/storage/postgres/operatorScorers';
import { DIRECTOR, PROVIDER_ADMIN } from 'src/common/constants/roles';
import { LISTENER_NAME, OperatorWakeRelay } from './operatorWake';
import { streamChanges } from './changes';
import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import {
  OPERATOR_ACCESS_CHANNEL,
  OUTBOX_WRITTEN_CHANNEL,
  PROJECTION_APPLIED_CHANNEL,
} from 'src/storage/postgres/projectionSignals';

// constants and types
import type { Response } from 'express';

/**
 * Desk wake-ups against a REAL Postgres, in the suite's own database: the tables and triggers are the ones the
 * migration runner made in global setup (084 included), not a copy built here. Every id is random, every row made
 * here is deleted, and the suite runs one file at a time, so nothing else writes to these channels meanwhile.
 *
 * What a mocked pool cannot show: that a notification is delivered at COMMIT and never for a rollback, that the
 * triggers see every writer of the three tables, and that a connection which was terminated is replaced.
 */
describe.skipIf(process.env.STORAGE_PROVIDER !== 'postgres')('operator desk wake-ups (real Postgres)', () => {
  const run = randomUUID().slice(0, 8);
  const provider = `wake-provider-${run}`;
  const tournament = (name: string) => `wake-${run}-${name}`;
  let pool: Pool;
  let relay: OperatorWakeRelay;
  let grants: PostgresGrantStorage;
  let assignments: PostgresAssignmentStorage;
  let memberships: PostgresUserProviderStorage;
  const users: string[] = [];
  const leaving: Array<() => void> = [];

  const desk = (tournamentId: string) => {
    const wake = vi.fn();
    leaving.push(joinOperatorRoom(tournamentId, wake));
    return wake;
  };
  async function user(role?: string) {
    const email = `wake-${run}-${users.length}@example.test`;
    const { rows } = await pool.query(`INSERT INTO users (email, password) VALUES ($1, 'x') RETURNING user_id`, [
      email,
    ]);
    users.push(rows[0].user_id);
    if (role) await memberships.upsert({ userId: rows[0].user_id, providerId: provider, providerRole: role });
    return { userId: rows[0].user_id as string, email };
  }
  const woken = (wake: ReturnType<typeof desk>, times: number) =>
    vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(times), { timeout: 5000, interval: 10 });
  /**
   * Proof that something did NOT wake a desk. Notifications are delivered in commit order, so once a marker sent
   * afterwards has arrived, anything committed before it has arrived too.
   */
  async function settled() {
    const marker = tournament(`marker-${randomUUID()}`);
    const wake = desk(marker);
    await pool.query('SELECT pg_notify($1, $2)', [OPERATOR_ACCESS_CHANNEL, marker]);
    await woken(wake, 1);
  }
  const grant = (tournamentId: string, userId: string) =>
    grants.create({ tournamentId, userId, providerId: provider, capability: 'canEnterScores', scope: {} });

  beforeAll(async () => {
    pool = new Pool({ ...getPostgresConfig(), max: 4 });
    grants = new PostgresGrantStorage(pool);
    assignments = new PostgresAssignmentStorage(pool);
    memberships = new PostgresUserProviderStorage(pool);
    relay = new OperatorWakeRelay(pool);
    relay.start();
    await vi.waitFor(() => expect(relay.status().listening).toBe(true), { timeout: 5000, interval: 10 });
  });
  afterEach(() => leaving.splice(0).forEach((leave) => leave()));
  afterAll(async () => {
    await relay?.onApplicationShutdown();
    if (!pool) return;
    await pool.query('DELETE FROM projection_queue WHERE tournament_id LIKE $1', [`wake-${run}-%`]);
    await pool.query('DELETE FROM tournament_grants WHERE tournament_id LIKE $1', [`wake-${run}-%`]);
    await pool.query('DELETE FROM tournament_assignments WHERE tournament_id LIKE $1', [`wake-${run}-%`]);
    await pool.query('DELETE FROM user_providers WHERE provider_id = $1', [provider]);
    await pool.query('DELETE FROM users WHERE user_id = ANY($1::uuid[])', [users]);
    await pool.end();
  });

  it('a scoring grant created or removed wakes the desks of its tournament, and of no other', async () => {
    const here = desk(tournament('grant')),
      elsewhere = desk(tournament('other'));
    const { userId } = await user();
    const { grantId } = await grant(tournament('grant'), userId);
    await woken(here, 1);
    await grants.revoke(grantId);
    await woken(here, 2);
    await grant(tournament('grant'), userId);
    await woken(here, 3);
    expect(await grants.revokeForSubject(userId, tournament('grant'))).toEqual({ revoked: 1 });
    await woken(here, 4);
    // Removing what is not there changes nothing, so it wakes nobody.
    await grants.revoke(grantId);
    await settled();
    expect(here).toHaveBeenCalledTimes(4);
    expect(elsewhere).not.toHaveBeenCalled();
  });

  it('an assignment made or removed wakes the desks of its tournament', async () => {
    const here = desk(tournament('assignment'));
    const { userId } = await user();
    const row = { tournamentId: tournament('assignment'), userId, providerId: provider, assignmentRole: 'SCORER' };
    await assignments.grant({ ...row, grantedBy: userId });
    await woken(here, 1);
    // The same assignment again writes no row.
    await assignments.grant({ ...row, grantedBy: userId });
    await settled();
    expect(here).toHaveBeenCalledTimes(1);
    await assignments.revoke(tournament('assignment'), userId);
    await woken(here, 2);
  });

  it('a scorer assigned inside a command wakes the desks when the command commits, and not if it rolls back', async () => {
    const here = desk(tournament('scorer'));
    const admin = await user(PROVIDER_ADMIN);
    const scorer = await user(DIRECTOR);
    const scorers = new OperatorScorers(pool);
    const assign = (client: any) =>
      commandTransaction.run({ pool, client, afterCommit: [] }, () =>
        scorers.assign({
          tournamentId: tournament('scorer'),
          provider,
          actor: admin.userId,
          email: scorer.email,
          admin: true,
          delegation: 'canAssignScorers',
        }),
      );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assign(client);
      await client.query('ROLLBACK');
      await settled();
      expect(here).not.toHaveBeenCalled();

      await client.query('BEGIN');
      await assign(client);
      // Written, not committed: nothing has been said yet.
      await settled();
      expect(here).not.toHaveBeenCalled();
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    // The assignment and the grant name the same tournament in one transaction: one notification.
    await woken(here, 1);
    await settled();
    expect(here).toHaveBeenCalledTimes(1);
  });

  it('writers that bypass the services are heard too: a bulk delete, a moved grant, a deleted user', async () => {
    const first = desk(tournament('bulk-1')),
      second = desk(tournament('bulk-2')),
      moved = desk(tournament('moved'));
    const one = await user(),
      two = await user();
    for (const [name, userId] of [
      ['bulk-1', one.userId],
      ['bulk-2', two.userId],
    ] as const) {
      await assignments.grant({
        tournamentId: tournament(name),
        userId,
        providerId: provider,
        assignmentRole: 'SCORER',
        grantedBy: null as never,
      });
    }
    await woken(first, 1);
    await woken(second, 1);

    // A provider's assignments removed in one statement, as a provider clean-up does.
    await pool.query('DELETE FROM tournament_assignments WHERE provider_id = $1', [provider]);
    await woken(first, 2);
    await woken(second, 2);

    // A grant moved to another tournament changes access at both.
    const { grantId } = await grant(tournament('bulk-1'), one.userId);
    await woken(first, 3);
    await pool.query('UPDATE tournament_grants SET tournament_id = $2 WHERE grant_id = $1', [
      grantId,
      tournament('moved'),
    ]);
    await woken(first, 4);
    await woken(moved, 1);

    // A deleted user takes their grants along, by the foreign key.
    await pool.query('DELETE FROM users WHERE user_id = $1', [one.userId]);
    await woken(moved, 2);
  });

  it('a membership removed or a role changed wakes every desk; a membership added or rewritten wakes none', async () => {
    const a = desk(tournament('member-a')),
      b = desk(tournament('member-b'));
    const member = await user();
    const row = { userId: member.userId, providerId: provider };
    await memberships.upsert({ ...row, providerRole: DIRECTOR });
    await memberships.upsert({ ...row, providerRole: DIRECTOR });
    await settled();
    expect([a, b].map((wake) => wake.mock.calls.length)).toEqual([0, 0]);

    await memberships.upsert({ ...row, providerRole: PROVIDER_ADMIN });
    await woken(a, 1);
    await woken(b, 1);
    await memberships.remove(member.userId, provider);
    await woken(a, 2);
    await woken(b, 2);
  });

  it('a desk that lost its grant has its stream closed; a desk that kept its grant is told to reread', async () => {
    const tournamentId = tournament('stream');
    const kept = await user(),
      removed = await user();
    await grant(tournamentId, kept.userId);
    const { grantId } = await grant(tournamentId, removed.userId);
    const open = async (userId: string) => {
      const write = vi.fn<(frame: string) => boolean>(() => true);
      const end = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), set: vi.fn(), once: vi.fn(), write, end };
      // The desk's admission, read from the table the way the mutation gate reads it.
      await streamChanges(res as unknown as Response, tournamentId, userId, async () =>
        Boolean((await grants.findForSubject(userId, tournamentId)).length),
      );
      return { write, end };
    };
    const keeper = await open(kept.userId);
    const loser = await open(removed.userId);
    try {
      await grants.revoke(grantId);
      await vi.waitFor(() => expect(loser.end).toHaveBeenCalledTimes(1), { timeout: 5000, interval: 10 });
      // Closed without a frame: its next connection is refused, which is how the desk learns access is gone.
      expect(loser.write.mock.calls).toEqual([['data: ready\n\n']]);
      await vi.waitFor(() => expect(keeper.write.mock.calls).toEqual([['data: ready\n\n'], ['data: changed\n\n']]), {
        timeout: 5000,
        interval: 10,
      });
      expect(keeper.end).not.toHaveBeenCalled();
    } finally {
      // Ends the stream that is still open, and its 45 s timer with it.
      await grants.revokeForSubject(kept.userId, tournamentId);
      await vi.waitFor(() => expect(keeper.end).toHaveBeenCalledTimes(1), { timeout: 5000, interval: 10 });
    }
  });

  it('wakes the desks of the tournaments the read model says it has applied', async () => {
    const a = desk(tournament('applied-a')),
      b = desk(tournament('applied-b')),
      c = desk(tournament('applied-c'));
    const ids = JSON.stringify([tournament('applied-a'), tournament('applied-b')]);
    await pool.query('SELECT pg_notify($1, $2)', [PROJECTION_APPLIED_CHANNEL, ids]);
    await woken(a, 1);
    await woken(b, 1);
    await settled();
    expect(c).not.toHaveBeenCalled();
  });

  it('tells the read side that outbox rows were written, once they can be read', async () => {
    const tournamentId = tournament('outbox');
    const outbox = new PostgresProjectionOutboxStorage(pool);
    const listener = new Client(getPostgresConfig());
    await listener.connect();
    try {
      const visible: number[] = [];
      const heard = new Promise<void>((resolve) => {
        listener.on('notification', (message) => {
          if (message.channel !== OUTBOX_WRITTEN_CHANNEL) return;
          // Read at the moment the notification is heard, by a session that did not write the rows.
          void pool
            .query('SELECT count(*)::int AS n FROM projection_queue WHERE tournament_id = $1', [tournamentId])
            .then(({ rows }) => {
              visible.push(rows[0].n);
              resolve();
            });
        });
      });
      await listener.query(`LISTEN ${OUTBOX_WRITTEN_CHANNEL}`);
      await outbox.enqueue([
        { tournamentId, op: 'upsert', table: 'match_ups', key: { match_up_id: 'm' }, row: {}, topic: 'test' },
      ]);
      await heard;
      expect(visible).toEqual([1]);
    } finally {
      await listener.end();
    }
  });

  it('listens again after its connection is terminated, and asks every desk to reread once it does', async () => {
    const a = desk(tournament('recover-a')),
      b = desk(tournament('recover-b'));
    const sessions = await pool.query(
      `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1`,
      [LISTENER_NAME],
    );
    expect(sessions.rows).toHaveLength(1);
    await pool.query('SELECT pg_terminate_backend($1)', [sessions.rows[0].pid]);
    await vi.waitFor(() => expect(relay.status().listening).toBe(false), { timeout: 5000, interval: 10 });

    // Changed while nobody listens: this notification is lost, so the desks are woken when listening resumes.
    const { userId } = await user();
    await grant(tournament('recover-a'), userId);
    expect(a).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(relay.status().listening).toBe(true), { timeout: 10000, interval: 10 });
    expect([a, b].map((wake) => wake.mock.calls.length)).toEqual([1, 1]);

    await grants.revokeForSubject(userId, tournament('recover-a'));
    await woken(a, 2);
    expect(b).toHaveBeenCalledTimes(1);
  });
});
