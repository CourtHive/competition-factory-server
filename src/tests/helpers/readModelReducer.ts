import { ProjectionDelta } from 'src/storage/interfaces/projection-outbox-storage.interface';

// ── In-memory delta reducer — mirrors the courthive-query consumer's apply
// semantics (upsert-by-PK with partial merge, update-by-key merge, delete-by-key)
// so we can compare the NET read-table state of two producer paths without a DB.
export const PK: Record<string, string[]> = {
  tournaments: ['tournament_id'],
  events: ['event_id'],
  draws: ['draw_id'],
  structures: ['structure_id'],
  seeds: ['structure_id', 'seed_number'],
  match_ups: ['match_up_id'],
  match_up_competitors: ['match_up_id', 'side_number', 'competitor_index'],
  entries: ['tournament_id', 'event_id', 'participant_id'],
  venues: ['venue_id'],
  courts: ['court_id'],
  order_of_play: ['tournament_id'],
  scheduling_profile: ['tournament_id', 'schedule_date', 'venue_id', 'round_order'],
  participant_publish: ['tournament_id'],
  tournament_venues: ['tournament_id', 'venue_id'],
  tournament_discovery: ['tournament_id'],
};

export function keyString(table: string, row: Record<string, any>): string {
  // Named error rather than `Cannot read properties of undefined (reading 'map')`. This map is one
  // of several places the read model's table list is enumerated, so it goes stale whenever a table
  // is added — and the raw TypeError points at this line instead of at the missing entry.
  const pk = PK[table];
  if (!pk) throw new Error(`projection-conformance: no PK mapping for read-model table '${table}'`);
  return pk.map((c) => String(row[c])).join('|');
}

export function matchesKey(row: Record<string, any>, key: Record<string, any>): boolean {
  return Object.entries(key).every(([k, v]) => row[k] === v);
}

/**
 * FK cascades the REAL schema performs but a naive in-memory reducer would not, so the
 * producer legitimately emits no explicit delete for the child. Mirrors the ON DELETE
 * CASCADE constraints in courthive-query's migrations; child → (parent table, join column).
 *
 * Without this the harness reports false positives — a deleteEvent emits a query_draws
 * delete and lets query_structures.draw_id cascade, which reads as an orphan here while
 * being perfectly correct in Postgres. Getting that wrong in the other direction is worse:
 * a cascade modelled here that the schema does NOT have would hide a real orphan, so this
 * map must track the migrations exactly.
 */
export const FK_CASCADES: Array<{ child: string; parent: string; column: string }> = [
  { child: 'structures', parent: 'draws', column: 'draw_id' },
  { child: 'match_up_competitors', parent: 'match_ups', column: 'match_up_id' },
  { child: 'courts', parent: 'venues', column: 'venue_id' },
];

export function applyFkCascades(tables: Record<string, Map<string, any>>): void {
  // repeat to a fixed point: draws -> structures could later feed another level
  let changed = true;
  while (changed) {
    changed = false;
    for (const { child, parent, column } of FK_CASCADES) {
      const childRows = tables[child];
      const parentRows = tables[parent];
      if (!childRows || !parentRows) continue;
      const live = new Set([...parentRows.values()].map((r: any) => r[column]));
      for (const [pk, row] of [...childRows]) {
        if (row[column] !== undefined && row[column] !== null && !live.has(row[column])) {
          childRows.delete(pk);
          changed = true;
        }
      }
    }
  }
}

export function applyDeltas(deltas: ProjectionDelta[]): Record<string, Map<string, any>> {
  const tables: Record<string, Map<string, any>> = {};
  for (const d of deltas) {
    const t = (tables[d.table] ??= new Map());
    if (d.op === 'upsert' && d.row) {
      const pk = keyString(d.table, d.row);
      t.set(pk, { ...(t.get(pk) ?? {}), ...d.row });
    } else if (d.op === 'update' && d.row) {
      for (const [pk, row] of t) if (matchesKey(row, d.key)) t.set(pk, { ...row, ...d.row });
    } else if (d.op === 'delete') {
      for (const [pk, row] of [...t]) if (matchesKey(row, d.key)) t.delete(pk);
    }
  }
  applyFkCascades(tables);
  return tables;
}

export function snapshot(tables: Record<string, Map<string, any>>, name: string): any[] {
  return [...(tables[name]?.values() ?? [])].sort((a, b) => keyString(name, a).localeCompare(keyString(name, b)));
}
