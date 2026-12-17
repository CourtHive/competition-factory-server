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

describe('bounded-load placement with current owners', () => {
  const withOwners = (corpus: PlacementTournament[], placed: Map<string, string>) =>
    corpus.map((t) => ({ ...t, current: placed.get(t.tournamentId) }));
  const moved = (corpus: PlacementTournament[], before: Map<string, string>, after: Map<string, string>) =>
    corpus.filter((t) => before.has(t.tournamentId) && before.get(t.tournamentId) !== after.get(t.tournamentId));

  // The rig's lifecycle mix: one busy small tournament, a few 1-2 MiB records and many small ones.
  const corpus = (): PlacementTournament[] =>
    ids(18).map((tournamentId, i) => ({ tournamentId, load: i === 0 ? 0.05 : [1, 2].includes(i % 6) ? 2 : 0.2 }));

  it('a tournament joining moves others under bounded load alone, and none when owners are kept', () => {
    const pool = processes(14);
    const before = placeBoundedLoad(corpus(), pool).byTournament;
    // Joiners whose arrival re-places someone else when nothing is kept: the instability being fixed.
    const disruptive = ids(40, 'joiner').filter((joiner) => {
      const grown = [...corpus(), { tournamentId: joiner, load: 2 }];
      return moved(corpus(), before, placeBoundedLoad(grown, pool).byTournament).length > 0;
    });
    expect(disruptive.length).toBeGreaterThan(0);
    for (const joiner of disruptive) {
      const grown = [...withOwners(corpus(), before), { tournamentId: joiner, load: 2 }];
      expect(moved(corpus(), before, placeBoundedLoad(grown, pool).byTournament)).toEqual([]);
    }
  });

  it('records growing move nothing while their processes stay within the keep cap', () => {
    const pool = processes(10);
    const start = ids(200).map((tournamentId, i) => ({ tournamentId, load: (i % 5) + 1 }));
    const before = placeBoundedLoad(start, pool).byTournament;
    const grown = start.map((t, i) => (i % 7 === 0 ? { ...t, load: t.load! * 1.3 } : t));
    expect(moved(start, before, placeBoundedLoad(grown, pool).byTournament).length).toBeGreaterThan(0);
    const after = placeBoundedLoad(withOwners(grown, before), pool);
    expect(moved(start, before, after.byTournament)).toEqual([]);
  });

  it('a process holding more than the keep cap keeps its heaviest tournaments up to the cap and sheds the rest', () => {
    const pool = processes(4);
    const all = ids(40).map((tournamentId, i) => ({ tournamentId, load: (i % 4) + 1, current: 'cfs-0' }));
    const { byTournament, loads } = placeBoundedLoad(all, pool, { epsilon: 0.25, keepEpsilon: 0.5 });
    const average = all.reduce((sum, t) => sum + t.load, 0) / pool.length;
    expect(loads.get('cfs-0')).toBeLessThanOrEqual(1.5 * average);
    expect(loads.get('cfs-0')).toBeGreaterThan(1.25 * average);
    // Total 100 over 4 processes: average 25, keep cap 37.5. Heaviest first: nine 4s (36), then a 1 still fits (37).
    const kept = all.filter((t) => byTournament.get(t.tournamentId) === 'cfs-0').map((t) => t.load);
    expect(kept.sort()).toEqual([1, 4, 4, 4, 4, 4, 4, 4, 4, 4]);
    for (const p of pool.slice(1)) expect(loads.get(p)).toBeLessThanOrEqual(1.25 * average + 4);
  });

  it('a giant stays on its process rather than move for being larger than the cap', () => {
    const pool = processes(4);
    // An owner that is not the giant's first choice, so plain placement would move it.
    const owner = pool.find((p) => p !== rendezvousProcess('giant', pool))!;
    const all = [
      { tournamentId: 'giant', load: 50, current: owner },
      ...ids(8).map((tournamentId) => ({ tournamentId })),
    ];
    expect(placeBoundedLoad(all, pool).byTournament.get('giant')).toBe(owner);
  });

  it('an owner that is not in the pool (gone, or never probed) is ignored: placed by load as before', () => {
    const pool = processes(5);
    const start = ids(60).map((tournamentId, i) => ({ tournamentId, load: (i % 3) + 1 }));
    const plain = placeBoundedLoad(start, pool).byTournament;
    const owned = placeBoundedLoad(
      start.map((t) => ({ ...t, current: 'cfs-gone' })),
      pool,
    ).byTournament;
    expect([...owned]).toEqual([...plain]);
  });

  it('a process leaving moves only its own tournaments when owners are kept', () => {
    const pool = processes(10);
    const start = ids(500).map((tournamentId, i) => ({ tournamentId, load: (i % 5) + 1 }));
    const before = placeBoundedLoad(start, pool).byTournament;
    const after = placeBoundedLoad(
      withOwners(start, before),
      pool.filter((p) => p !== 'cfs-3'),
    ).byTournament;
    const others = start.filter((t) => before.get(t.tournamentId) !== 'cfs-3');
    expect(moved(others, before, after)).toEqual([]);
  });

  it('is deterministic whatever order the tournaments arrive in, and refuses a keep cap below the cap', () => {
    const pool = processes(6);
    const start = ids(80).map((tournamentId, i) => ({ tournamentId, load: (i % 4) + 1, current: `cfs-${i % 2}` }));
    const forward = placeBoundedLoad(start, pool).byTournament;
    const reversed = placeBoundedLoad([...start].reverse(), pool).byTournament;
    for (const t of start) expect(reversed.get(t.tournamentId)).toBe(forward.get(t.tournamentId));
    expect(() => placeBoundedLoad([], ['p'], { epsilon: 0.5, keepEpsilon: 0.25 })).toThrow('INVALID_KEEP_EPSILON');
  });

  it('never holds a process to less than the average plus one tournament: two may stay where they are claimed', () => {
    // 13 equal tournaments on 14 processes, two claimed by one: (1 + 0.5) x 13/14 is less than two tournaments.
    const pool = processes(14);
    const all = ids(13).map((tournamentId, i) => ({ tournamentId, current: `cfs-${i === 12 ? 0 : i}` }));
    const placed = placeBoundedLoad(all, pool, { epsilon: 0.25, keepEpsilon: 0.5 });
    expect(1.5 * (13 / 14)).toBeLessThan(2);
    expect(placed.keepCapacity).toBe(2);
    expect([...placed.decisions.values()].every((decision) => decision === 'kept')).toBe(true);
    expect(placed.loads.get('cfs-0')).toBe(2);

    // A third claimed there is over the floor and is moved.
    const crowded = [...all, { tournamentId: 'third', current: 'cfs-0' }];
    const third = placeBoundedLoad(crowded, pool, { epsilon: 0.25, keepEpsilon: 0.5 });
    expect([...third.decisions.values()].filter((decision) => decision === 'displaced')).toHaveLength(1);
    expect(third.loads.get('cfs-0')).toBe(2);
  });

  it('in a large pool the floor binds only for a tournament that is large next to the average', () => {
    const pool = processes(4);
    // Average 25, largest 4: the floor (29) is under 1.5 x 25, so the cap stays 37.5.
    const even = ids(40).map((tournamentId, i) => ({ tournamentId, load: (i % 4) + 1 }));
    expect(placeBoundedLoad(even, pool, { keepEpsilon: 0.5 }).keepCapacity).toBe(37.5);
    // One record of 40 beside them: average 35, floor 40 + 40 = 80 over 1.5 x 35 = 52.5.
    const giant = [...even, { tournamentId: 'giant', load: 40 }];
    expect(placeBoundedLoad(giant, pool, { keepEpsilon: 0.5 }).keepCapacity).toBe(80);
  });

  it('reports how each tournament was decided', () => {
    // Average 3 on two processes; keep cap max(1.5 x 3, 3 + 2) = 5. On a: A and B (2 each) are kept, 4; E (2, last
    // on id) would make 6, so it is displaced.
    const placed = placeBoundedLoad(
      [
        { tournamentId: 'A', load: 2, current: 'a' },
        { tournamentId: 'B', load: 2, current: 'a' },
        { tournamentId: 'E', load: 2, current: 'a' },
        { tournamentId: 'C', load: 0, current: 'elsewhere' },
        { tournamentId: 'D', load: 0 },
      ],
      ['a', 'b'],
      { epsilon: 0.25, keepEpsilon: 0.5 },
    );
    expect(Object.fromEntries(placed.decisions)).toEqual({
      A: 'kept',
      B: 'kept',
      E: 'displaced',
      C: 'ownerNotInPool',
      D: 'noOwner',
    });
    expect(placed.byTournament.get('A')).toBe('a');
    expect(placed.byTournament.get('E')).toBe('b');
    expect(placed.decisions.size).toBe(placed.byTournament.size);
  });
});
