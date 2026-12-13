import { getCurrentSummary } from '../src/condense.js';
import { expect, it, vi } from 'vitest';
import { condenseSchedulingChurn } from '../src/condensers/schedulingChurn.js';
import { condenseMutationLog } from '../src/condensers/mutationLog.js';
import type { AuditRow } from '../src/db.js';

it('reports confirmed schedule changes and keeps all attempts in the mutation log', () => {
  const rows = ['rejected', 'partial', 'applied'].map((status): AuditRow => ({
    audit_id: status,
    tournament_id: 'review',
    occurred_at: '2026-12-13T00:00:00Z',
    action_type: 'MUTATION',
    methods: [{ method: 'clearScheduledMatchUps' }],
    status,
  }));
  expect(condenseSchedulingChurn(rows).rows).toHaveLength(1);
  expect(condenseSchedulingChurn(rows.slice(0, 2)).rows).toEqual([]);
  expect(condenseMutationLog(rows).rows.map((row) => row.status)).toEqual(['rejected', 'partial', 'applied']);
});

it('rebuilds an older stored schedule report once', async () => {
  let data: any = { rows: [{ description: 'Cleared all scheduled matchUps' }] };
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.startsWith('SELECT * FROM audit_summary')) return { rows: [{ data }] };
    if (sql.startsWith('SELECT * FROM audit_log'))
      return { rows: [{ status: 'rejected', methods: [{ method: 'clearScheduledMatchUps' }] }] };
    if (!sql.startsWith('INSERT INTO audit_summary')) throw new Error(sql);
    data = JSON.parse(String(params[5]));
    return { rows: [] };
  });
  const read = () => getCurrentSummary({ query } as any, 'fixture', 'audit.schedulingChurn');
  expect((await read())?.data.rows).toEqual([]);
  query.mockClear();
  expect((await read())?.data.rows).toEqual([]);
  expect(query).toHaveBeenCalledTimes(1);
});
