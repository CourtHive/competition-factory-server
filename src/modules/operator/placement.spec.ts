import { optionsRequest, placementRequest, requireOpenSlot, requirePlaced } from './placement';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { joinOperatorRoom, notifyOperators } from '../messaging/realtime/operatorChanges';
import { defined, itemStructure } from '../../tests/helpers/defined';
import { describe, expect, it, vi } from 'vitest';
import { mocksEngine } from 'competition-factory';
import { streamChanges } from './changes';

// constants and types
import type { Response } from 'express';

function fixture() {
  const { tournamentRecord: record } = mocksEngine.generateTournamentRecord({
    nonRandom: 1024,
    drawProfiles: [{ drawSize: 4 }],
    venueProfiles: [{ courtsCount: 1 }],
    startDate: '2099-01-03',
    endDate: '2099-01-04',
  });
  record.localTimeZone = 'UTC';
  const venue = defined(record.venues?.[0]);
  const court = defined(venue.courts?.[0]);
  court.dateAvailability = [{ startTime: '07:00', endTime: '21:00' }];
  const event = defined(record.events?.[0]);
  const draw = defined(event.drawDefinitions?.[0]);
  const rows = defined(itemStructure(draw.structures?.[0]).matchUps).filter((row) => row.roundNumber === 1);
  const target = {
    tournamentId: record.tournamentId,
    eventId: event.eventId,
    drawId: draw.drawId,
    matchUpId: rows[0].matchUpId,
  };
  rows[0].schedule = { scheduledDate: '2099-01-03', scheduledTime: '11:00' };
  const body = {
    ...rows[0].schedule,
    target,
    venueId: venue.venueId,
    courtId: court.courtId,
    courtOrder: 1,
    timeZone: 'UTC',
    commandId: 'first-placement',
  };
  return { record, rows, body, command: placementRequest(body) };
}

describe('operator first placement', () => {
  it('allows only a named intention without overrides, invented scopes or arbitrary schedules', () => {
    const { body } = fixture();
    for (const patch of [
      { overrideScheduleLock: true },
      { courtOrder: 0 },
      { courtId: '' },
      { scheduledTime: '25:01' },
      { commandId: 'bad' },
      { schedule: {} },
      { method: 'save' },
    ])
      expect(() => placementRequest({ ...body, ...patch })).toThrow(BadRequestException);
    expect(() => optionsRequest({ target: body.target, proposedTime: '24:00' })).toThrow(BadRequestException);
    expect(() => optionsRequest({ target: body.target, courtOrder: 1 })).toThrow(BadRequestException);
  });
  it('rechecks participants, time and occupied courts and verifies the changed record before save', () => {
    const { command, record, rows } = fixture();
    expect(() => requireOpenSlot(command, record)).not.toThrow();
    expect(() => requirePlaced(command, record)).toThrow(ConflictException);
    expect(() => requireOpenSlot({ ...command, timeZone: 'America/New_York' }, record)).toThrow(ConflictException);
    rows[1].schedule = { ...command.schedule, courtOrder: 2 };
    expect(() => requireOpenSlot(command, record)).toThrow(ConflictException);
    delete rows[1].schedule;
    rows[0].schedule = command.schedule;
    expect(() => requireOpenSlot(command, record)).toThrow(ConflictException);
    expect(() => requirePlaced(command, record)).not.toThrow();
  });
  it('isolates tournament notifications, omits payload and drops departed listeners', () => {
    const first = vi.fn(),
      other = vi.fn();
    const leave = joinOperatorRoom('a', first);
    const done = joinOperatorRoom('b', other);
    notifyOperators('a');
    leave();
    notifyOperators('a');
    done();
    expect(first.mock.calls).toEqual([[]]);
    expect(other).not.toHaveBeenCalled();
  });
  it('refuses a subscription before opening a stream', async () => {
    await expect(streamChanges({} as never, 't', 'user', async () => false)).rejects.toThrow(ForbiddenException);
  });

  it('combines bursts, checks access again before delivery and closes the stream on revocation', async () => {
    vi.useFakeTimers();
    const write = vi.fn(() => true);
    const end = vi.fn();
    const stream = { status: vi.fn().mockReturnThis(), set: vi.fn(), once: vi.fn(), write, end };
    const admitted = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    try {
      await streamChanges(stream as unknown as Response, 't', 'observer', admitted);
      notifyOperators('t');
      notifyOperators('t');
      notifyOperators('other');
      await vi.advanceTimersByTimeAsync(149);
      expect(write.mock.calls).toEqual([['data: ready\n\n']]);
      await vi.advanceTimersByTimeAsync(1);
      expect(write.mock.calls).toEqual([['data: ready\n\n'], ['data: changed\n\n']]);
      notifyOperators('t');
      await vi.advanceTimersByTimeAsync(150);
      expect(end).toHaveBeenCalledTimes(1);
      notifyOperators('t');
      await vi.advanceTimersByTimeAsync(46000);
      expect(admitted).toHaveBeenCalledTimes(3);
      expect(write).toHaveBeenCalledTimes(2);
      expect(end).toHaveBeenCalledTimes(1);
    } finally {
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
  });
});
