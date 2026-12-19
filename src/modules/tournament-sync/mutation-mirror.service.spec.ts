import { MutationMirrorService, MirrorQueueEntry, UNATTRIBUTED_MIRROR_ACTOR } from './mutation-mirror.service';
import { commandTransaction } from 'src/storage/postgres/commandTransaction';
import { commandFingerprint } from 'src/storage/postgres/commandReceipts';
import { RelayConfig } from '../relay/relay.config';

// In-memory queue that simulates the Postgres table
let queue: MirrorQueueEntry[] = [];
let nextSeq = 1;

const mockPool = {
  query: vi.fn(async (sql: string, params?: any[]) => {
    const text = sql.replace(/\s+/g, ' ').trim();

    if (text.includes('INSERT INTO mutation_mirror_queue')) {
      const entry: MirrorQueueEntry = {
        sequence: nextSeq++,
        tournamentIds: params![0],
        methods: JSON.parse(params![1]),
        createdAt: new Date().toISOString(),
        attempts: 0,
        commandId: params![2],
        commandActor: params![3],
        commandFingerprint: params![4],
      };
      queue.push(entry);
      return { rows: [entry] };
    }

    if (text.includes('SELECT COUNT')) {
      return { rows: [{ count: queue.length }] };
    }

    if (text.includes('SELECT sequence')) {
      const limit = params![0];
      const rows = queue.slice(0, limit).map((e) => ({
        sequence: e.sequence,
        tournament_ids: e.tournamentIds,
        methods: e.methods,
        created_at: e.createdAt,
        attempts: e.attempts,
        last_error: e.lastError ?? null,
        command_id: e.commandId ?? null,
        command_actor: e.commandActor ?? null,
        command_fingerprint: e.commandFingerprint ?? null,
      }));
      return { rows };
    }

    if (text.includes('SET command_id = COALESCE')) {
      const entry = queue.find((e) => e.sequence === params![0]);
      if (!entry) return { rows: [] };
      entry.commandId ??= params![1];
      entry.commandActor ??= params![2];
      entry.commandFingerprint ??= params![3];
      return {
        rows: [
          {
            sequence: entry.sequence,
            tournament_ids: entry.tournamentIds,
            methods: entry.methods,
            created_at: entry.createdAt,
            attempts: entry.attempts,
            last_error: entry.lastError ?? null,
            command_id: entry.commandId,
            command_actor: entry.commandActor,
            command_fingerprint: entry.commandFingerprint,
          },
        ],
      };
    }

    if (text.includes('DELETE FROM mutation_mirror_queue')) {
      queue = queue.filter((e) => e.sequence !== params![0]);
      return { rows: [] };
    }

    if (text.includes('SET attempts = attempts + 1')) {
      const entry = queue.find((e) => e.sequence === params![0]);
      if (entry) {
        entry.attempts += 1;
        entry.lastError = params![1];
      }
      return { rows: [] };
    }

    return { rows: [] };
  }),
};

const originalFetch = global.fetch;

describe('MutationMirrorService', () => {
  const ORIGINAL = { ...process.env };
  let service: MutationMirrorService;

  beforeEach(async () => {
    process.env.UPSTREAM_SERVER_URL = 'https://cloud.example.test';
    process.env.UPSTREAM_API_KEY = 'mirror-key-123';
    const config = new RelayConfig();
    service = new MutationMirrorService(config, mockPool as any);

    queue = [];
    nextSeq = 1;
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL };
    global.fetch = originalFetch;
    service.onModuleDestroy();
  });

  describe('enqueue', () => {
    it('enqueues a mutation payload', async () => {
      await service.enqueue({
        tournamentIds: ['t1'],
        methods: [{ method: 'setTournamentDates', params: { startDate: '2026-01-01' } }],
      });

      let result: any = await service.depth();
      expect(result).toBe(1);
    });

    it('preserves sequence ordering across multiple enqueues', async () => {
      await service.enqueue({ tournamentIds: ['t1'], methods: [{ method: 'a' }] });
      await service.enqueue({ tournamentIds: ['t2'], methods: [{ method: 'b' }] });
      await service.enqueue({ tournamentIds: ['t3'], methods: [{ method: 'c' }] });

      let result: any = await service.depth();
      expect(result).toBe(3);
    });
  });

  describe('identity', () => {
    it('stores the original command identity with the row and forwards it as mirroredCommand', async () => {
      const bodies: any[] = [];
      global.fetch = vi.fn().mockImplementation(async (_url, opts) => {
        bodies.push(JSON.parse(opts.body));
        return Response.json({ success: true });
      });
      await service.enqueue({
        tournamentIds: ['t1'],
        methods: [{ method: 'a' }],
        commandId: 'client-key-0001',
        commandActor: 'user-1',
        commandFingerprint: 'f'.repeat(64),
      });

      expect(queue[0]).toMatchObject({ commandId: 'client-key-0001', commandActor: 'user-1' });
      await service.drainOnce();
      expect(bodies[0].mirroredCommand).toEqual({
        commandId: 'client-key-0001',
        actor: 'user-1',
        fingerprint: 'f'.repeat(64),
      });
    });

    it('mints a key for a command that had none, stores it, and every resend reuses it', async () => {
      const bodies: any[] = [];
      global.fetch = vi
        .fn()
        .mockImplementationOnce(async (_url, opts) => {
          bodies.push(JSON.parse(opts.body));
          throw new Error('socket hang up');
        })
        .mockImplementationOnce(async (_url, opts) => {
          bodies.push(JSON.parse(opts.body));
          return Response.json({ success: true });
        });
      const methods = [{ method: 'a' }];
      await service.enqueue({ tournamentIds: ['t1'], methods });

      const minted = queue[0].commandId;
      expect(minted).toMatch(/^mirror-[0-9a-f-]{36}$/);
      expect(queue[0].commandActor).toBe(UNATTRIBUTED_MIRROR_ACTOR);
      expect(queue[0].commandFingerprint).toBe(commandFingerprint({ tournamentIds: ['t1'], methods }));

      await service.drainOnce();
      await service.drainOnce();
      expect(bodies.map((body) => body.mirroredCommand.commandId)).toEqual([minted, minted]);
    });

    it('gives a row queued before 083 an identity once, before its first post, and reuses it', async () => {
      const bodies: any[] = [];
      global.fetch = vi
        .fn()
        .mockImplementationOnce(async (_url, opts) => {
          bodies.push(JSON.parse(opts.body));
          throw new Error('socket hang up');
        })
        .mockImplementationOnce(async (_url, opts) => {
          bodies.push(JSON.parse(opts.body));
          return Response.json({ success: true });
        });
      queue.push({
        sequence: nextSeq++,
        tournamentIds: ['t1'],
        methods: [{ method: 'a' }],
        createdAt: '',
        attempts: 0,
      });

      await service.drainOnce();
      expect(queue[0].commandId).toMatch(/^mirror-/);
      await service.drainOnce();
      expect(bodies[0].mirroredCommand.commandId).toBe(bodies[1].mirroredCommand.commandId);
      expect(await service.depth()).toBe(0);
    });

    it('writes on the command connection when called inside a command transaction', async () => {
      const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
      await commandTransaction.run({ pool: mockPool as any, client: client as any, afterCommit: [] }, () =>
        service.enqueue({ tournamentIds: ['t1'], methods: [{ method: 'a' }] }),
      );
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO mutation_mirror_queue'),
        expect.any(Array),
      );
      expect(queue).toHaveLength(0);
    });

    it('is enabled only with a pool and an upstream URL', () => {
      expect(service.isEnabled).toBe(true);
      delete process.env.UPSTREAM_SERVER_URL;
      expect(new MutationMirrorService(new RelayConfig(), mockPool as any).isEnabled).toBe(false);
      process.env.UPSTREAM_SERVER_URL = 'https://cloud.example.test';
      expect(new MutationMirrorService(new RelayConfig()).isEnabled).toBe(false);
    });
  });

  describe('drainOnce', () => {
    it('sends enqueued mutations to upstream', async () => {
      global.fetch = vi.fn().mockResolvedValue(Response.json({ success: true }));

      await service.enqueue({
        tournamentIds: ['t1'],
        methods: [{ method: 'setTournamentDates', params: {} }],
      });

      let result: any = await service.drainOnce();
      expect(result.sent).toBe(1);
      expect(result.failed).toBe(0);

      // Queue should be empty after drain
      expect(await service.depth()).toBe(0);

      // Verify fetch was called with correct URL and auth
      expect(global.fetch).toHaveBeenCalledWith(
        'https://cloud.example.test/factory',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer mirror-key-123',
          }),
        }),
      );
    });

    it.each([
      [{ error: 'Tournament not found' }, 'Tournament not found'],
      [{ success: true, error: { code: 'REFUSED' } }, 'REFUSED'],
      [{}, 'Upstream did not confirm mutation'],
    ])('retains the first unconfirmed mutation and holds later entries', async (body, reason) => {
      global.fetch = vi.fn().mockResolvedValue(Response.json(body));
      await service.enqueue({ tournamentIds: ['t1'], methods: [{ method: 'first' }] });
      await service.enqueue({ tournamentIds: ['t1'], methods: [{ method: 'second' }] });
      expect(await service.drainOnce()).toEqual({ sent: 0, failed: 1 });
      expect(await service.depth()).toBe(2);
      expect(queue[0].lastError).toBe(reason);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('returns zero when queue is empty', async () => {
      let result: any = await service.drainOnce();
      expect(result.sent).toBe(0);
      expect(result.failed).toBe(0);
    });

    it('nacks and stops on failure — preserves ordering', async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));

      await service.enqueue({ tournamentIds: ['t1'], methods: [{ method: 'a' }] });
      await service.enqueue({ tournamentIds: ['t2'], methods: [{ method: 'b' }] });

      let result: any = await service.drainOnce();
      expect(result.sent).toBe(0);
      expect(result.failed).toBe(1);

      // Both entries still in queue (stopped after first failure)
      expect(await service.depth()).toBe(2);
    });

    it('drains multiple entries in sequence order', async () => {
      const postBodies: any[] = [];
      global.fetch = vi.fn().mockImplementation(async (_url, opts) => {
        postBodies.push(JSON.parse(opts.body));
        return Response.json({ success: true });
      });

      await service.enqueue({ tournamentIds: ['t1'], methods: [{ method: 'first' }] });
      await service.enqueue({ tournamentIds: ['t2'], methods: [{ method: 'second' }] });

      let result: any = await service.drainOnce();
      expect(result.sent).toBe(2);
      expect(postBodies[0].methods[0].method).toBe('first');
      expect(postBodies[1].methods[0].method).toBe('second');
    });

    it('increments attempts on nack', async () => {
      global.fetch = vi
        .fn()
        .mockRejectedValueOnce(new Error('fail'))
        .mockResolvedValueOnce(Response.json({ success: true }));

      await service.enqueue({ tournamentIds: ['t1'], methods: [{ method: 'a' }] });

      // First drain: fails
      await service.drainOnce();
      expect(await service.depth()).toBe(1);
      expect(queue[0].attempts).toBe(1);

      // Second drain: succeeds
      let result: any = await service.drainOnce();
      expect(result.sent).toBe(1);
      expect(await service.depth()).toBe(0);
    });
  });
});
