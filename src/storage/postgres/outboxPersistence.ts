import { Pool, PoolClient } from 'pg';

/**
 * Whether the projection outbox is written to the WAL (READ_MODEL_TABLES).
 *
 * The outbox (`projection_queue`) is derived data: every row in it can be rebuilt from the stored tournament records.
 * Measured under a scoring load, the read model was about 80% of the WAL a score wrote, and making the outbox and the
 * read-model tables UNLOGGED removed nearly all of it. An unlogged table writes no WAL, but a crash empties it, it is
 * not copied to streaming replicas, and physical base backups skip its contents.
 *
 *   unlogged (default)  the outbox writes no WAL. After a crash Projection-Producer finds its sentinel gone and
 *                       requests a rebuild of every tournament (see recoverFromCrash).
 *   logged              the outbox is crash-safe and replicated, for a deployment that wants every table so.
 *
 * Applied by Projection-Producer at start, under its singleton lock, and only where a table's persistence differs, so
 * a restart with an unchanged setting changes nothing. A switch rewrites the table under an exclusive lock (a
 * maintenance-window action); switching to logged also writes the whole table to the WAL.
 *
 * The query consumer follows the outbox by default: its tables are unlogged exactly when the outbox is. A read model
 * that is unlogged while the outbox is logged is the one combination where a crash leaves nobody to start the rebuild.
 */
export type OutboxPersistence = 'unlogged' | 'logged';

export const OUTBOX_TABLES = ['projection_queue', 'projection_outbox_sentinel'] as const;

export function outboxPersistenceSetting(env: Record<string, string | undefined> = process.env): OutboxPersistence {
  const value = (env.READ_MODEL_TABLES ?? 'unlogged').trim().toLowerCase();
  if (value === 'unlogged' || value === 'logged') return value;
  throw new Error(`READ_MODEL_TABLES must be 'unlogged' or 'logged', not '${env.READ_MODEL_TABLES}'`);
}

type Queryable = Pool | PoolClient;

/**
 * Tables outside the outbox that reference it. A logged table cannot reference an unlogged one, so any such reference
 * would make a switch fail part-way; it is refused before anything is altered.
 */
async function foreignReferences(db: Queryable): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT c.conrelid::regclass::text AS referencing, c.confrelid::regclass::text AS referenced
       FROM pg_constraint c
      WHERE c.contype = 'f'
        AND c.confrelid::regclass::text = ANY($1)
        AND NOT (c.conrelid::regclass::text = ANY($1))`,
    [OUTBOX_TABLES],
  );
  return rows.map((r) => `${r.referencing} → ${r.referenced}`);
}

/** Set each outbox table to the setting where it differs. Returns the tables switched. */
export async function reconcileOutboxPersistence(db: Queryable, setting: OutboxPersistence): Promise<string[]> {
  const references = await foreignReferences(db);
  if (references.length) {
    throw new Error(
      `READ_MODEL_TABLES=${setting} refused: tables outside the outbox reference it (${references.join(', ')})`,
    );
  }
  const want = setting === 'unlogged' ? 'u' : 'p';
  const { rows } = await db.query(
    `SELECT relname FROM pg_class
      WHERE relkind = 'r' AND relnamespace = current_schema()::regnamespace AND relname = ANY($1) AND relpersistence <> $2
      ORDER BY relname`,
    [OUTBOX_TABLES, want],
  );
  const switched: string[] = [];
  for (const { relname } of rows) {
    // relname comes from the catalog and is one of OUTBOX_TABLES
    await db.query(`ALTER TABLE ${relname} SET ${setting === 'unlogged' ? 'UNLOGGED' : 'LOGGED'}`);
    switched.push(relname);
  }
  return switched;
}

/**
 * After a crash the unlogged outbox and its sentinel come back empty. With the sentinel gone, request a snapshot and
 * the participant documents of every tournament (the request tables are logged and owned here), then write a new
 * sentinel row with a new epoch, in one transaction. Returns how many tournaments were requested, or undefined when
 * the sentinel was present (no crash).
 */
export async function recoverFromCrash(pool: Pool): Promise<number | undefined> {
  const present = await pool.query('SELECT 1 FROM projection_outbox_sentinel WHERE id = 1');
  if (present.rows.length) return undefined;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // only one recovery, even if two producers raced past the check above
    const claimed = await client.query(
      'INSERT INTO projection_outbox_sentinel DEFAULT VALUES ON CONFLICT (id) DO NOTHING RETURNING epoch',
    );
    if (!claimed.rows.length) {
      await client.query('ROLLBACK');
      return undefined;
    }
    const snapshots = await client.query(
      `INSERT INTO projection_snapshot_requests (tournament_id, source)
       SELECT tournament_id, 'outbox-reset' FROM tournaments ON CONFLICT (tournament_id) DO NOTHING`,
    );
    await client.query(
      `INSERT INTO projection_document_requests (tournament_id, source)
       SELECT tournament_id, 'outbox-reset' FROM tournaments ON CONFLICT (tournament_id) DO NOTHING`,
    );
    await client.query('COMMIT');
    return snapshots.rowCount ?? 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
