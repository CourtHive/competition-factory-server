import { MutationMirrorService } from '../tournament-sync/mutation-mirror.service';
import { SenderService } from './sender.service';

describe.each(['mirror', 'sender'])('%s scheduled drain', (name) => {
  afterEach(() => vi.useRealTimers());
  it('backs off after a queue failure, resumes draining, and stops on shutdown', async () => {
    vi.useFakeTimers();
    const config = {
      role: 'local',
      cloudRelayUrl: 'https://example.invalid',
      upstreamServerUrl: 'https://example.invalid',
      drainIntervalMs: 1000,
    };
    const peek = vi.fn().mockRejectedValueOnce(new Error('database disconnected')).mockResolvedValue([]);
    const worker =
      name === 'sender'
        ? new SenderService(config as any, { peek } as any)
        : new MutationMirrorService(
            config as any,
            {
              query: async (sql: string) => (sql.includes('CREATE TABLE') ? { rows: [] } : { rows: await peek() }),
            } as any,
          );
    await worker.onModuleInit();
    await vi.advanceTimersToNextTimerAsync();
    expect(peek).toHaveBeenCalledTimes(1);
    await vi.advanceTimersToNextTimerAsync();
    expect(peek).toHaveBeenCalledTimes(2);
    worker.onModuleDestroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});
