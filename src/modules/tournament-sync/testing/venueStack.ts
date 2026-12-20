import { PostgresProjectionOutboxStorage } from 'src/storage/postgres/postgres-projection-outbox.storage';
import { PostgresParticipationStorage } from 'src/storage/postgres/postgres-participation.storage';
import { MutationServicesService } from 'src/modules/mutation-services/mutation-services.service';
import { PostgresTournamentStorage } from 'src/storage/postgres/postgres-tournament.storage';
import { PostgresCalendarStorage } from 'src/storage/postgres/postgres-calendar.storage';
import { PostgresProviderStorage } from 'src/storage/postgres/postgres-provider.storage';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { CommandReceipts } from 'src/storage/postgres/commandReceipts';
import { FactoryService } from 'src/modules/factory/factory.service';
import { MutationMirrorService } from '../mutation-mirror.service';
import { RelayConfig } from '../../relay/relay.config';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

const MIGRATIONS = [
  '001-initial-schema.sql',
  '011-add-mutation-mirror-queue.sql',
  '039-add-projection-outbox.sql',
  '042-add-tournament-owner-epoch.sql',
  '045-add-participation-index.sql',
  '046-participation-issuing-organisation.sql',
  '047-add-calendar-tournaments.sql',
  '054-command-receipts.sql',
  '055-projection-snapshot-id-and-requests.sql',
  '061-tournament-storage-layout.sql',
  '062-tournament-shards.sql',
  '067-shard-cache-revisions.sql',
  '068-shards-are-the-record.sql',
  '071-shard-participants-row.sql',
  '079-tournament-updated-at-advances.sql',
  '080-shard-by-default-never-refuses-a-tournament.sql',
  '083-mutation-mirror-queue.sql',
];

export interface VenueStack {
  schema: string;
  /** The venue's own pool: ONE connection, so nothing in a command may take a second one (C1). */
  pool: Pool;
  /** A separate connection for assertions and fault injection. */
  admin: Pool;
  mirror: MutationMirrorService;
  receipts: CommandReceipts;
  facade: TournamentStorageService;
  /** The venue's real FactoryService, as `POST /factory` reaches it. */
  factory: FactoryService;
  mirrorRows: () => Promise<any[]>;
  receiptCount: () => Promise<number>;
  close: () => Promise<void>;
}

/**
 * A venue (INSTANCE_ROLE=local) server's mutation path on real Postgres, in a scratch schema: its storage, receipts,
 * mutation mirror and FactoryService, wired as Nest wires them. The mirror reads UPSTREAM_SERVER_URL / UPSTREAM_API_KEY
 * from the environment when it posts; it is enabled when UPSTREAM_SERVER_URL is set at the time of the call.
 */
export async function startVenueStack(providerId: string): Promise<VenueStack> {
  const schema = `venue_mirror_${randomUUID().replace(/-/g, '')}`;
  const admin = new Pool(getPostgresConfig());
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ ...getPostgresConfig(), options: `-c search_path=${schema}`, max: 1 });
  for (const file of MIGRATIONS)
    await pool.query(await readFile(join(__dirname, '../../../storage/postgres/migrations', file), 'utf8'));
  await pool.query(
    `INSERT INTO providers (provider_id, organisation_abbreviation, organisation_name, data) VALUES ($1, $2, $3, '{}')`,
    [providerId, `V${providerId.slice(0, 8)}`, 'Venue Provider'],
  );

  const outbox = new PostgresProjectionOutboxStorage(pool);
  // The read model is not under test here, whatever the developer's .env enables.
  (outbox as any).isEnabled = false;
  const facade = new TournamentStorageService(
    new PostgresTournamentStorage(pool),
    new PostgresProviderStorage(pool),
    new PostgresCalendarStorage(pool),
    outbox,
    new PostgresParticipationStorage(pool),
    pool,
  );
  const receipts = new CommandReceipts(pool);
  const mirror = new MutationMirrorService(new RelayConfig(), pool);
  const mutationServices = new MutationServicesService(outbox, {} as any, receipts, undefined, mirror);
  const factory = new FactoryService(
    facade,
    {} as any,
    mutationServices,
    {} as any,
    undefined as any,
    {} as any,
    {} as any,
    {} as any,
  );

  return {
    schema,
    pool,
    admin,
    mirror,
    receipts,
    facade,
    factory,
    mirrorRows: async () => (await admin.query(`SELECT * FROM ${schema}.mutation_mirror_queue ORDER BY sequence`)).rows,
    receiptCount: async () =>
      Number((await admin.query(`SELECT count(*) FROM ${schema}.command_receipts`)).rows[0].count),
    close: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    },
  };
}
