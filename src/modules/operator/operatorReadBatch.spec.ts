import { markRecordRevision } from 'src/storage/postgres/recordRevision';
import { defined, itemStructure } from '../../tests/helpers/defined';
import { OperatorMatchService } from './operator-match.service';
import { OperatorReadBatch } from './operatorReadBatch';
import { ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { mocksEngine } from 'competition-factory';

// constants and types
import type { TournamentStorageService } from 'src/storage/tournament-storage.service';

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

describe('operator detail bursts', () => {
  it('shares a read-only SELECT, independently authorizes each desk and isolates results', async () => {
    const { tournamentRecord: record } = mocksEngine.generateTournamentRecord({
      nonRandom: 904,
      drawProfiles: [{ drawSize: 8 }],
    });
    record.parentOrganisation = { organisationId: 'p', organisationName: 'Club', organisationAbbreviation: 'C' };
    const event = defined(record.events?.[0]);
    const draw = defined(event.drawDefinitions?.[0]);
    const matches = defined(itemStructure(draw.structures?.[0]).matchUps).filter((m) => m.roundNumber === 1);
    const target = (i: number) => ({
      tournamentId: record.tournamentId,
      eventId: event.eventId,
      drawId: draw.drawId,
      matchUpId: matches[i].matchUpId,
    });
    const user = (userId: string) => ({
      userId,
      email: 'example@example.test',
      isSuperAdmin: false,
      globalRoles: [],
      providerIds: ['p'],
      actingProviderId: 'p',
      providerRoles: userId === 'director' ? { p: 'PROVIDER_ADMIN' } : { p: 'DIRECTOR' },
    });
    markRecordRevision(record, record.tournamentId, 'one');
    freeze(record);
    const fetchTournamentRecords = vi.fn(async () => ({ tournamentRecords: { [record.tournamentId]: record } }));
    const findForSubject = vi.fn(async (userId: string, tournamentId: string) =>
      (userId === 'revoked'
        ? []
        : userId === 'director'
          ? ['canEnterScores', 'canEditParticipantDetails', 'canModifySchedule']
          : ['canEnterScores']
      ).map((capability) => ({ capability, providerId: 'p', scope: {}, userId, tournamentId })),
    );
    const gate = vi.fn(async ({ actor }) => (actor === 'blocked' ? 'denied' : null));
    const service = new OperatorMatchService(
      {} as never,
      { fetchTournamentRecords } as never,
      { gate } as never,
      { findForSubject } as never,
    );
    const [a, b, c, d] = await Promise.all([
      service.read(target(0), user('director')),
      service.read(target(0), user('scorer')),
      service.read(target(1), user('scorer')),
      service.read(target(0), user('scorer')),
      expect(service.read(target(0), user('revoked'))).rejects.toBeInstanceOf(ForbiddenException),
      expect(service.read(target(0), user('blocked'))).rejects.toBeInstanceOf(ForbiddenException),
    ]);
    expect(fetchTournamentRecords).toHaveBeenCalledTimes(1);
    expect(findForSubject).toHaveBeenCalledTimes(6);
    expect(a).toHaveProperty('presence');
    expect(a).toHaveProperty('dispatch');
    expect(b).not.toHaveProperty('presence');
    expect(b).not.toHaveProperty('dispatch');
    expect(b.match.audience).toBe('recorder');
    expect(b.match).not.toBe(d.match);
    expect(c.match.matchUpId).toBe(target(1).matchUpId);
    expect(b.match.matchUpId).toBe(target(0).matchUpId);
    await service.read(target(0), user('scorer'));
    expect(fetchTournamentRecords).toHaveBeenCalledTimes(2);
  });

  it('closes admission before starting storage, including failed and slow reads', async () => {
    let fail!: (error: Error) => void;
    let notify!: () => void;
    const first = new Promise<never>((_, reject) => {
      fail = reject;
    });
    const began = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const fetchTournamentRecords = vi
      .fn()
      .mockImplementationOnce(() => {
        notify();
        return first;
      })
      .mockResolvedValue({ fetched: 1 });
    const storage = { fetchTournamentRecords } as unknown as TournamentStorageService;
    const batch = new OperatorReadBatch();
    const a = batch.snapshot(storage, 'a');
    const b = batch.snapshot(storage, 'a');
    expect(a).toBe(b);
    await began;
    await expect(batch.snapshot(storage, 'a')).resolves.toEqual({ fetched: 1 });
    const refused = expect(a).rejects.toThrow('storage failure');
    fail(new Error('storage failure'));
    await refused;
    await expect(batch.snapshot(storage, 'a')).resolves.toEqual({ fetched: 1 });
    expect(fetchTournamentRecords).toHaveBeenCalledTimes(3);
  });

  it('separates tournaments and caps the number of readers sharing one snapshot', async () => {
    const fetchTournamentRecords = vi.fn(async ({ tournamentId }) => tournamentId);
    const storage = { fetchTournamentRecords } as unknown as TournamentStorageService;
    const batch = new OperatorReadBatch();
    const tasks = Array.from({ length: 33 }, () => batch.snapshot(storage, 'a'));
    const result = await Promise.all([...tasks, batch.snapshot(storage, 'b')]);
    expect(result).toEqual([...Array(33).fill('a'), 'b']);
    expect(fetchTournamentRecords).toHaveBeenCalledTimes(3);
  });
});
