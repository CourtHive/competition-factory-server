import { parseInvalidation, placementChannel } from './placementInvalidation';
import { describe, expect, it } from 'vitest';
import {
  type PlacementOverrides,
  type TournamentFacts,
  placementGroup,
  emptyOverrides,
  resolvePool,
} from './resolvePool';

const NOW = Date.UTC(2026, 11, 13, 12);
const HOUR = 60 * 60 * 1000;
const day = (offset: number) => new Date(NOW + offset * 24 * HOUR).toISOString().slice(0, 10);

const live: TournamentFacts = { tournamentId: 'live', providerId: 'p1', startDate: day(-1), endDate: day(1) };
const archive: TournamentFacts = { tournamentId: 'archive', providerId: 'p1', startDate: day(-30), endDate: day(-20) };
const future: TournamentFacts = { tournamentId: 'future', providerId: 'p2', startDate: day(20), endDate: day(22) };
const undated: TournamentFacts = { tournamentId: 'undated', providerId: 'p1' };

function overrides(
  tournaments: Record<string, [string, number]> = {},
  providers: Record<string, [string, number]> = {},
): PlacementOverrides {
  const rows = (entries: Record<string, [string, number]>) =>
    new Map(Object.entries(entries).map(([id, [pool, setAt]]) => [id, { pool, setAt, setBy: 'test' }]));
  return { tournaments: rows(tournaments), providers: rows(providers) };
}

const resolve = (
  members: TournamentFacts[],
  { rows = emptyOverrides(), active = {} as Record<string, number>, activeHours = 48 } = {},
) =>
  resolvePool({
    members,
    overrides: rows,
    activity: new Map(Object.entries(active).map(([id, hoursAgo]) => [id, { lastMutationAt: NOW - hoursAgo * HOUR }])),
    now: NOW,
    activeHours,
  });

describe('resolvePool: one tournament', () => {
  it('rule 3, the date class: construction -> future, live -> present, archive -> past, unknown -> present', () => {
    expect(resolve([future])).toEqual({ pool: 'future', rule: 'date', dateClass: 'construction' });
    expect(resolve([live])).toEqual({ pool: 'present', rule: 'date', dateClass: 'live' });
    expect(resolve([archive])).toEqual({ pool: 'past', rule: 'date', dateClass: 'archive' });
    expect(resolve([undated])).toEqual({ pool: 'present', rule: 'date', dateClass: 'unknown' });
  });

  it('an activeDates entry for today makes an archive-dated tournament live', () => {
    expect(resolve([{ ...archive, activeDates: [day(0)] }])).toMatchObject({ pool: 'present', dateClass: 'live' });
  });

  it('dates outrank activity: a dated tournament stays in its date pool while it is being edited', () => {
    // A tournament being built before its start date, and a completed one being corrected.
    expect(resolve([future], { active: { future: 1 } })).toEqual({
      pool: 'future',
      rule: 'date',
      dateClass: 'construction',
    });
    expect(resolve([archive], { active: { archive: 1 } })).toEqual({
      pool: 'past',
      rule: 'date',
      dateClass: 'archive',
    });
    expect(resolve([live], { active: { live: 1 } })).toEqual({ pool: 'present', rule: 'date', dateClass: 'live' });
  });

  it('rule 4, activity, names only a tournament whose dates give no class; it stays in present either way', () => {
    expect(resolve([undated], { active: { undated: 47 } })).toEqual({ pool: 'present', rule: 'activity' });
    expect(resolve([undated], { active: { undated: 49 } })).toEqual({
      pool: 'present',
      rule: 'date',
      dateClass: 'unknown',
    });
    expect(resolve([undated], { active: { undated: 2 }, activeHours: 1 })).toMatchObject({ rule: 'date' });
  });

  it("rule 2, the provider's override, outranks activity and dates", () => {
    const rows = overrides({}, { p1: ['premium', 1] });
    expect(resolve([archive], { rows, active: { archive: 1 } })).toEqual({ pool: 'premium', rule: 'provider' });
    expect(resolve([future], { rows })).toMatchObject({ pool: 'future', rule: 'date' });
  });

  it("rule 1, the tournament's own override, outranks its provider's", () => {
    const rows = overrides({ archive: ['present', 1] }, { p1: ['premium', 2] });
    expect(resolve([archive], { rows })).toEqual({ pool: 'present', rule: 'override' });
  });
});

describe('resolvePool: a linked group is placed as one', () => {
  it('the dates: the most live member decides (live > construction > archive)', () => {
    expect(resolve([archive, future])).toMatchObject({ pool: 'future', dateClass: 'construction' });
    expect(resolve([archive, future, live])).toMatchObject({ pool: 'present', dateClass: 'live' });
    expect(resolve([archive, { ...archive, tournamentId: 'archive-2' }])).toMatchObject({ pool: 'past' });
  });

  it("activity does not move a dated group; an undated group's activity is any member's", () => {
    expect(resolve([archive, future], { active: { future: 3 } })).toMatchObject({ pool: 'future', rule: 'date' });
    const undated2 = { ...undated, tournamentId: 'undated-2' };
    expect(resolve([undated, undated2], { active: { 'undated-2': 3 } })).toEqual({ pool: 'present', rule: 'activity' });
  });

  it("any member's override row places the group; the newest row wins", () => {
    expect(resolve([archive, future], { rows: overrides({ future: ['premium', 1] }) })).toEqual({
      pool: 'premium',
      rule: 'override',
    });
    const rows = overrides({ future: ['premium', 1], archive: ['past', 2] });
    expect(resolve([archive, future], { rows })).toEqual({ pool: 'past', rule: 'override' });
  });

  it("any member's provider row places the group; the newest wins", () => {
    const rows = overrides({}, { p1: ['past', 5], p2: ['premium', 9] });
    expect(resolve([archive, future], { rows })).toEqual({ pool: 'premium', rule: 'provider' });
  });

  it('the group is the tournament and its linked peers, sorted; the smallest id is the key', () => {
    expect(placementGroup({ tournamentId: 'm', linkedTournamentIds: ['z', 'a', 'm', 'a'] })).toEqual(['a', 'm', 'z']);
    expect(placementGroup({ tournamentId: 'm' })).toEqual(['m']);
    // A peer known not to exist (deleted) is not a member.
    expect(placementGroup({ tournamentId: 'm', linkedTournamentIds: ['a', 'z'] }, (id) => id !== 'a')).toEqual([
      'm',
      'z',
    ]);
  });

  it('every member of a symmetric link resolves the same group and pool', () => {
    const a = { ...archive, tournamentId: 'a', linkedTournamentIds: ['a', 'b'] };
    const b = { ...future, tournamentId: 'b', linkedTournamentIds: ['a', 'b'] };
    const byId = new Map([a, b].map((t) => [t.tournamentId, t]));
    for (const t of [a, b]) {
      const members = placementGroup(t).map((id) => byId.get(id)!);
      expect(members.map((m) => m.tournamentId)).toEqual(['a', 'b']);
      expect(resolve(members).pool).toBe('future');
    }
  });

  it('no members at all is present', () => {
    expect(resolve([])).toMatchObject({ pool: 'present' });
  });
});

describe('placement invalidation messages', () => {
  it('folds the Redis database index into the channel', () => {
    expect(placementChannel('redis://127.0.0.1:6379/15')).toBe('cfs:routing:placement:15');
    expect(placementChannel('redis://127.0.0.1:6379')).toBe('cfs:routing:placement:0');
  });

  it('reads what the script publishes and drops what it cannot read', () => {
    expect(parseInvalidation(JSON.stringify({ tournamentIds: ['a', 1, ''], providerIds: ['p'] }))).toEqual({
      tournamentIds: ['a'],
      providerIds: ['p'],
    });
    expect(parseInvalidation('{}')).toEqual({ tournamentIds: undefined, providerIds: undefined });
    expect(parseInvalidation('not json')).toBeUndefined();
    expect(parseInvalidation('null')).toBeUndefined();
  });
});
