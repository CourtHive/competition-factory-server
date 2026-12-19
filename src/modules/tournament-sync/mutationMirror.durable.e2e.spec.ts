import { commandFingerprint } from 'src/storage/postgres/commandReceipts';
import { startVenueStack, type VenueStack } from './testing/venueStack';
import { storedRecord } from 'src/tests/helpers/storageLayouts';
import { UNATTRIBUTED_MIRROR_ACTOR } from './mutation-mirror.service';
import { mocksEngine } from 'competition-factory';
import { randomUUID } from 'node:crypto';

/**
 * DURABLE WITH THE COMMIT (SITE_SERVER_LAN_RESILIENCE §2.1 D3, §4.1). On a venue server the mutation mirror's queue
 * row must commit with the record it describes: a mutation the venue acknowledged always reaches the queue, and a
 * rolled-back one never does. The invariant every case below asserts: the record changed <=> exactly one row exists.
 *
 * Control: before this change FactoryService enqueued the row fire-and-forget after COMMIT, on the pool. Against that
 * code the "mirror insert fails" case commits the record and leaves NO row (a lost mutation), and fails here.
 */
const PROVIDER_ID = randomUUID();
const TOURNAMENT_ID = `mirror-durable-${randomUUID()}`;

describe('mutation mirror: the queue row commits with the command', () => {
  const ENV = { ...process.env };
  let venue: VenueStack;

  const storedName = async () => (await storedRecord(venue.pool, TOURNAMENT_ID))?.tournamentName;
  const rename = (tournamentName: string, identity?: { commandId: string; commandActor: string }) => {
    const sent: any = {
      tournamentIds: [TOURNAMENT_ID],
      methods: [{ method: 'setTournamentName', params: { tournamentName } }],
    };
    return identity ? { ...sent, ...identity, commandFingerprint: commandFingerprint(sent) } : sent;
  };
  const injectFault = async (table: string) => {
    await venue.admin.query(`CREATE OR REPLACE FUNCTION ${venue.schema}.injected_fault() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected fault'; END $$ LANGUAGE plpgsql`);
    await venue.admin.query(
      `CREATE TRIGGER injected_fault BEFORE INSERT ON ${venue.schema}.${table}
       FOR EACH ROW EXECUTE FUNCTION ${venue.schema}.injected_fault()`,
    );
  };
  const clearFault = async (table: string) =>
    venue.admin.query(`DROP TRIGGER IF EXISTS injected_fault ON ${venue.schema}.${table}`);

  beforeAll(async () => {
    process.env.UPSTREAM_SERVER_URL = 'http://upstream.invalid';
    venue = await startVenueStack(PROVIDER_ID);
    expect(venue.mirror.isEnabled).toBe(true);
  });
  afterAll(async () => {
    process.env = { ...ENV };
    await venue?.close();
  });
  beforeEach(async () => {
    await venue.admin.query(
      `TRUNCATE ${venue.schema}.tournaments, ${venue.schema}.tournament_shells, ${venue.schema}.tournament_rosters,
        ${venue.schema}.draw_definitions, ${venue.schema}.tournament_storage_layout, ${venue.schema}.command_receipts,
        ${venue.schema}.mutation_mirror_queue`,
    );
    const { tournamentRecord } = mocksEngine.generateTournamentRecord({
      tournamentAttributes: {
        tournamentId: TOURNAMENT_ID,
        tournamentName: 'Before',
        parentOrganisation: {
          organisationId: PROVIDER_ID,
          organisationName: 'Venue Provider',
          organisationAbbreviation: 'VP',
        },
      },
      participantsProfile: { participantsCount: 8 },
    });
    let result: any = await venue.facade.saveTournamentRecord({ tournamentRecord });
    expect(result.success).toBe(true);
  });

  it('a committed durable command has exactly one row, carrying its identity and canonical methods', async () => {
    const sent = rename('After', { commandId: randomUUID(), commandActor: 'user-1' });
    let result: any = await venue.factory.executionQueue(structuredClone(sent), {});
    expect(result.success).toBe(true);

    expect(await storedName()).toBe('After');
    const rows = await venue.mirrorRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tournament_ids: [TOURNAMENT_ID],
      methods: sent.methods,
      command_id: sent.commandId,
      command_actor: 'user-1',
      command_fingerprint: sent.commandFingerprint,
    });
  });

  it('a committed command without a commandId has one row, with a key minted once and stored', async () => {
    const sent = rename('After');
    let result: any = await venue.factory.executionQueue(structuredClone(sent), {});
    expect(result.success).toBe(true);

    expect(await storedName()).toBe('After');
    const rows = await venue.mirrorRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].command_id).toMatch(/^mirror-[0-9a-f-]{36}$/);
    expect(rows[0].command_actor).toBe(UNATTRIBUTED_MIRROR_ACTOR);
    expect(rows[0].command_fingerprint).toBe(commandFingerprint(sent));
    // receipt-less: the transaction exists for the row, not for deduplication
    expect(await venue.receiptCount()).toBe(0);
  });

  it.each([
    ['with', { commandId: randomUUID(), commandActor: 'user-1' }],
    ['without', undefined],
  ])('a mirror insert that fails rolls the command back (%s a commandId)', async (_label, identity) => {
    await injectFault('mutation_mirror_queue');
    try {
      await expect(venue.factory.executionQueue(rename('After', identity), {})).rejects.toThrow();
    } finally {
      await clearFault('mutation_mirror_queue');
    }
    expect(await storedName()).toBe('Before');
    expect(await venue.mirrorRows()).toHaveLength(0);
    expect(await venue.receiptCount()).toBe(0);
  });

  it('a transaction that rolls back after the row was written leaves no row', async () => {
    await injectFault('command_receipts');
    try {
      await expect(
        venue.factory.executionQueue(rename('After', { commandId: randomUUID(), commandActor: 'user-1' }), {}),
      ).rejects.toThrow();
    } finally {
      await clearFault('command_receipts');
    }
    expect(await storedName()).toBe('Before');
    expect(await venue.mirrorRows()).toHaveLength(0);
  });

  it('a refused command writes neither the record nor a row', async () => {
    const refused = {
      tournamentIds: [TOURNAMENT_ID],
      methods: [{ method: 'deleteEvents', params: { eventIds: ['no-such-event'] } }],
    };
    await expect(venue.factory.executionQueue(refused, {})).rejects.toThrow();
    expect(await venue.mirrorRows()).toHaveLength(0);
  });

  it('a deduplicated resend writes no second row', async () => {
    const sent = rename('After', { commandId: randomUUID(), commandActor: 'user-1' });
    await venue.factory.executionQueue(structuredClone(sent), {});
    let result: any = await venue.factory.executionQueue(structuredClone(sent), {});
    expect(result.deduplicated).toBe(true);
    expect(await venue.mirrorRows()).toHaveLength(1);
  });

  it('with the mirror disabled, a command writes no row and runs as before', async () => {
    delete process.env.UPSTREAM_SERVER_URL;
    try {
      expect(venue.mirror.isEnabled).toBe(false);
      let result: any = await venue.factory.executionQueue(rename('After'), {});
      expect(result.success).toBe(true);
    } finally {
      process.env.UPSTREAM_SERVER_URL = 'http://upstream.invalid';
    }
    expect(await storedName()).toBe('After');
    expect(await venue.mirrorRows()).toHaveLength(0);
  });
});
