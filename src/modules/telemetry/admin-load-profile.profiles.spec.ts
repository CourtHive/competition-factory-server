import { AdminLoadProfileController } from './admin-load-profile.controller';

/**
 * The profile half of the admin load-profile surface: read-only routes over the builder, a rebuild that is refused
 * while the builder is off, and no route that writes a placement.
 */

function controller(enabled: boolean) {
  const profiles: any = {
    isEnabled: enabled,
    getStatus: vi.fn(() => ({ enabled, pending: 0 })),
    recommendations: vi.fn(async () => [{ tournament_id: 't-1', recommendation: 'premium' }]),
    read: vi.fn(async (id: string) => (id === 't-1' ? { tournament_id: 't-1', profile: {} } : undefined)),
    regenerate: vi.fn(async (id: string) => ({ profile: { tournamentId: id } })),
  };
  const loadProfile: any = { getStatus: () => ({ enabled: false }) };
  return { profiles, route: new AdminLoadProfileController({} as any, loadProfile, {} as any, profiles) };
}

describe('admin load-profile: tournament profiles', () => {
  it('lists recommendations, validating the kind and clamping the limit', async () => {
    const { profiles, route } = controller(false);
    expect(await route.recommendations('dedicated')).toMatchObject({ success: false });
    expect(profiles.recommendations).not.toHaveBeenCalled();

    expect(await route.recommendations('lock-bound', '100000')).toMatchObject({ success: true, enabled: false });
    expect(profiles.recommendations).toHaveBeenLastCalledWith({ kind: 'lock-bound', limit: 500 });
    await route.recommendations(undefined, 'x');
    expect(profiles.recommendations).toHaveBeenLastCalledWith({ kind: undefined, limit: 50 });
  });

  it('reads a stored profile, or computes one without storing it', async () => {
    const { profiles, route } = controller(false);
    expect(await route.profile('t-1')).toMatchObject({ success: true, stored: true, tournament_id: 't-1' });
    expect(await route.profile('t-2')).toEqual({ success: false, error: 'No profile stored' });
    expect(await route.profile('t-2', 'true')).toEqual({
      success: true,
      stored: false,
      profile: { tournamentId: 't-2' },
    });
    expect(profiles.regenerate).toHaveBeenCalledWith('t-2', ['manual'], { save: false });
  });

  it('refuses a stored rebuild while the builder is off, and runs one when it is on', async () => {
    const off = controller(false);
    expect(await off.route.regenerateProfile('t-1')).toEqual({
      success: false,
      error: 'LOAD_PROFILE_BUILDER_ENABLED is off',
    });
    expect(off.profiles.regenerate).not.toHaveBeenCalled();

    const on = controller(true);
    expect(await on.route.regenerateProfile('t-1')).toEqual({ success: true, profile: { tournamentId: 't-1' } });
  });

  it('reports the builder in the status', () => {
    const { route } = controller(true);
    expect(route.status()).toMatchObject({ success: true, profileBuilder: { enabled: true, pending: 0 } });
  });
});
