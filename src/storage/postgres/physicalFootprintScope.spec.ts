import { everyTournamentAllowed, physicalFootprintScope } from './physicalFootprintScope';

const READS = { CFS_PHYSICAL_FOOTPRINT_READS: 'true' };
const EVERY = { ...READS, CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS: '*' };

describe('which tournaments are read partly', () => {
  it('names nobody while physical reads are off, whatever the list says', () => {
    expect(physicalFootprintScope({ CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS: 'a,*' })).toEqual({
      every: false,
      everyRefused: false,
      tournamentIds: [],
    });
    expect(physicalFootprintScope({ ...EVERY, CFS_PHYSICAL_FOOTPRINT_READS: 'TRUE' }).every).toBe(false);
  });

  it('reads the ids named, trimmed, and skips the empty ones', () => {
    expect(physicalFootprintScope({ ...READS, CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS: ' a,b ,, c' })).toEqual({
      every: false,
      everyRefused: false,
      tournamentIds: ['a', 'b', 'c'],
    });
    expect(physicalFootprintScope(READS).tournamentIds).toEqual([]);
  });

  it.each([{ NODE_ENV: 'test' }, { NODE_ENV: 'development' }, {}])(
    'accepts every tournament outside a production build (%o)',
    (env) => {
      expect(physicalFootprintScope({ ...EVERY, ...env })).toMatchObject({ every: true, everyRefused: false });
    },
  );

  it('accepts every tournament in a production build on a development host', () => {
    const env = { ...EVERY, NODE_ENV: 'production', APP_MODE: 'development' };
    expect(everyTournamentAllowed(env)).toBe(true);
    expect(physicalFootprintScope(env)).toEqual({ every: true, everyRefused: false, tournamentIds: [] });
  });

  // A production build is a production host unless it says, exactly, that it is a development host.
  it.each([
    { APP_MODE: 'production' },
    { APP_MODE: undefined },
    { APP_MODE: '' },
    { APP_MODE: 'Development' },
    { APP_MODE: 'dev' },
    { APP_MODE: 'staging' },
    { APP_MODE: 'undefined' },
  ])('refuses every tournament in a production build with %o', (mode) => {
    const env = { ...EVERY, NODE_ENV: 'production', ...mode };
    expect(everyTournamentAllowed(env)).toBe(false);
    expect(physicalFootprintScope(env)).toEqual({ every: false, everyRefused: true, tournamentIds: [] });
  });

  it('keeps the ids named beside a refused `*`', () => {
    const env = {
      ...READS,
      NODE_ENV: 'production',
      APP_MODE: 'production',
      CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS: 'a, *,b',
    };
    expect(physicalFootprintScope(env)).toEqual({ every: false, everyRefused: true, tournamentIds: ['a', 'b'] });
  });

  it('reads the process environment when given none', () => {
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', 'only');
    try {
      expect(physicalFootprintScope().tournamentIds).toEqual(['only']);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
