import { PostgresGrantStorage } from './postgres-grant.storage';

// tournament_grants.user_id is a UUID referencing users(user_id). A provider or provisioner API key acts with a
// synthetic subject (`provisioner:…`), and Postgres refuses to cast it, so asking would throw. Since the mutation
// gate now refuses a request whose grant read throws (P68), the store must answer "no grants" for such a subject
// without querying, or every API-key mutation is refused with 503.
const USER = '3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d';
const TID = 't-1';

function storage() {
  const query = vi.fn<(sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>>(async () => ({ rows: [] }));
  return { store: new PostgresGrantStorage({ query }), query };
}

describe('PostgresGrantStorage — subjects that cannot hold a grant', () => {
  it.each(['provisioner:prov-key', 'provider:prov-1', '', 'not-a-uuid'])(
    'answers no grants for %j without querying Postgres',
    async (subject) => {
      const { store, query } = storage();
      await expect(store.findForSubject(subject, TID)).resolves.toEqual([]);
      await expect(store.findForCatalogue(subject, 'prov-1', [TID])).resolves.toEqual([]);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('still queries for a real user id', async () => {
    const { store, query } = storage();
    await store.findForSubject(USER, TID);
    await store.findForCatalogue(USER, 'prov-1', [TID]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][1]).toEqual([USER, TID]);
  });

  it('lets a real read failure through, so the gate can refuse rather than run unscoped', async () => {
    const store = new PostgresGrantStorage({ query: vi.fn().mockRejectedValue(new Error('connection terminated')) });
    await expect(store.findForSubject(USER, TID)).rejects.toThrow('connection terminated');
  });
});
