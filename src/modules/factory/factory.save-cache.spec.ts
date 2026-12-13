import { createCache } from 'cache-manager';
import { FactoryController } from './factory.controller';

it('invalidates each replaced tournament and retains unrelated entries', async () => {
  const source = new Map(['a', 'b', 'c'].map((id) => [id, 1]));
  const service = {
    getAssistantContext: async ({ tournamentId }) => ({ revision: source.get(tournamentId) }),
    saveTournamentRecords: async ({ tournamentRecords }) => {
      for (const id of Object.keys(tournamentRecords)) source.set(id, 2);
      return { success: true };
    },
  };
  const controller = new FactoryController(service as any, {} as any, {} as any, {} as any, createCache() as any);
  for (const id of source.keys()) await controller.getAssistantContext(id);
  await controller.saveTournamentRecords({
    tournamentRecords: { a: { tournamentId: 'a' }, b: { tournamentId: 'b' } },
  } as any);
  for (const id of ['a', 'b']) expect(await controller.getAssistantContext(id)).toEqual({ revision: 2 });
  expect(await controller.getAssistantContext('c')).toEqual({ revision: 1, _cached: true });
});

it.each([{ error: 'refused' }, { success: true, deduplicated: true }])(
  'retains entries after a refusal or receipt replay',
  async (result) => {
    const read = vi.fn(async () => ({ revision: 1 }));
    const service = { getAssistantContext: read, saveTournamentRecords: async () => result };
    const controller = new FactoryController(service as any, {} as any, {} as any, {} as any, createCache() as any);
    await controller.getAssistantContext('a');
    expect(await controller.saveTournamentRecords({ tournamentRecord: { tournamentId: 'a' } } as any)).toEqual(result);
    expect(await controller.getAssistantContext('a')).toMatchObject({ revision: 1, _cached: true });
    expect(read).toHaveBeenCalledTimes(1);
  },
);
