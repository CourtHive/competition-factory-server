import { placeBoundedLoad, rendezvousProcess, rendezvousRanking, type PlacementTournament } from './placement';
import { describe, expect, it } from 'vitest';

const processes = (n: number) => Array.from({ length: n }, (_, i) => `cfs-${i}`);
const ids = (n: number, prefix = 't') => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
const maxLoad = (loads: Map<string, number>) => Math.max(...loads.values());

/** Heavy tournaments whose ids all rank `target` first: what id-correlated hashing can do to a real corpus. */
function clusteredOn(target: string, pool: string[], count: number): string[] {
  const found: string[] = [];
  for (let i = 0; found.length < count; i++)
    if (rendezvousProcess(`heavy-${i}`, pool) === target) found.push(`heavy-${i}`);
  return found;
}

describe('rendezvous ranking', () => {
  it('ranks every process once, the same way every time', () => {
    const pool = processes(7);
    const ranking = rendezvousRanking('t-1', pool);
    expect([...ranking].sort()).toEqual([...pool].sort());
    expect(rendezvousRanking('t-1', [...pool].reverse())).toEqual(ranking);
  });

  it('spreads tournaments across a pool', () => {
    const pool = processes(10);
    const counts = new Map(pool.map((p) => [p, 0]));
    for (const id of ids(5000))
      counts.set(rendezvousProcess(id, pool), (counts.get(rendezvousProcess(id, pool)) ?? 0) + 1);
    for (const count of counts.values()) expect(Math.abs(count - 500)).toBeLessThan(500 * 0.2);
  });

  it('a process leaving moves only the tournaments that were on it', () => {
    const pool = processes(10);
    const smaller = pool.filter((p) => p !== 'cfs-3');
    for (const id of ids(2000)) {
      const before = rendezvousProcess(id, pool);
      if (before !== 'cfs-3') expect(rendezvousProcess(id, smaller)).toBe(before);
    }
  });
});

describe('bounded-load placement', () => {
  it('heavy tournaments whose ids cluster on one process: plain hashing overloads it, bounded load does not', () => {
    const pool = processes(10);
    const heavy = clusteredOn('cfs-0', pool, 20).map((tournamentId) => ({ tournamentId, load: 10 }));
    const light = ids(180).map((tournamentId) => ({ tournamentId, load: 1 }));
    const tournaments: PlacementTournament[] = [...heavy, ...light];
    const total = 20 * 10 + 180;

    // Control: placement blind to load puts every heavy tournament on cfs-0.
    const blind = new Map(pool.map((p) => [p, 0]));
    for (const t of tournaments) {
      const p = rendezvousProcess(t.tournamentId, pool);
      blind.set(p, (blind.get(p) ?? 0) + (t.load ?? 1));
    }
    expect(blind.get('cfs-0')).toBeGreaterThanOrEqual(200);

    const placed = placeBoundedLoad(tournaments, pool, { epsilon: 0.25 });
    expect(placed.capacity).toBeCloseTo(1.25 * (total / 10));
    expect(maxLoad(placed.loads)).toBeLessThanOrEqual(placed.capacity);
    const heavyHomes = new Set(heavy.map((t) => placed.byTournament.get(t.tournamentId)));
    expect(heavyHomes.size).toBeGreaterThanOrEqual(8);
    expect([...placed.loads.values()].reduce((a, b) => a + b, 0)).toBe(total);
  });

  it('keeps the rig’s shape mix within the cap at every process count', () => {
    // One tournament in ten is 1 MB (load 5), one in ten the dozen-event shape (3), the rest 200 KB (1).
    const corpus = ids(288).map((tournamentId, i) => ({ tournamentId, load: i % 10 === 1 ? 5 : i % 10 === 3 ? 3 : 1 }));
    for (const n of [10, 14, 20, 26]) {
      const placed = placeBoundedLoad(corpus, processes(n), { epsilon: 0.25 });
      expect(maxLoad(placed.loads)).toBeLessThanOrEqual(placed.capacity);
      expect(placed.byTournament.size).toBe(288);
    }
  });

  it('places a tournament heavier than the cap on the least-loaded process instead of refusing it', () => {
    const pool = processes(4);
    const placed = placeBoundedLoad(
      [{ tournamentId: 'giant', load: 100 }, ...ids(40).map((tournamentId) => ({ tournamentId, load: 1 }))],
      pool,
      { epsilon: 0 },
    );
    expect(placed.byTournament.get('giant')).toBeDefined();
    expect(placed.byTournament.size).toBe(41);
    // The giant fills one process; the forty small ones spread over the other three.
    const giantHome = placed.byTournament.get('giant')!;
    const smallOnGiant = ids(40).filter((id) => placed.byTournament.get(id) === giantHome).length;
    expect(smallOnGiant).toBe(0);
  });

  it('is deterministic whatever order the tournaments arrive in', () => {
    const pool = processes(6);
    const corpus = ids(120).map((tournamentId, i) => ({ tournamentId, load: (i % 7) + 1 }));
    const once = placeBoundedLoad(corpus, pool);
    const again = placeBoundedLoad([...corpus].reverse(), [...pool].reverse());
    expect([...again.byTournament].sort()).toEqual([...once.byTournament].sort());
  });

  it('a process leaving moves its own tournaments and few others', () => {
    const pool = processes(10);
    const corpus = ids(500).map((tournamentId, i) => ({ tournamentId, load: (i % 5) + 1 }));
    const before = placeBoundedLoad(corpus, pool);
    const after = placeBoundedLoad(
      corpus,
      pool.filter((p) => p !== 'cfs-3'),
    );
    const others = corpus.filter((t) => before.byTournament.get(t.tournamentId) !== 'cfs-3');
    const stayed = others.filter(
      (t) => after.byTournament.get(t.tournamentId) === before.byTournament.get(t.tournamentId),
    );
    expect(stayed.length / others.length).toBeGreaterThan(0.8);
  });

  it('defaults a missing load to 1 and refuses bad input', () => {
    const placed = placeBoundedLoad([{ tournamentId: 'a' }, { tournamentId: 'b' }], processes(2), { epsilon: 0 });
    expect(placed.capacity).toBe(1);
    expect(new Set(placed.byTournament.values()).size).toBe(2);
    expect(() => placeBoundedLoad([], [])).toThrow('NO_PROCESSES');
    expect(() => placeBoundedLoad([], ['a', 'a'])).toThrow('DUPLICATE_PROCESSES');
    expect(() => placeBoundedLoad([{ tournamentId: 'a', load: -1 }], ['p'])).toThrow('INVALID_LOAD');
    expect(() => placeBoundedLoad([], ['p'], { epsilon: -1 })).toThrow('INVALID_EPSILON');
    expect(() => placeBoundedLoad([{ tournamentId: 'a' }, { tournamentId: 'a' }], ['p'])).toThrow(
      'DUPLICATE_TOURNAMENT',
    );
  });
});
