import { MutationServicesService } from './mutation-services.service';

// The mutation mirror is handed to every executionQueue path through the bag, and the command writes the mirror's
// queue row in its own transaction (real Postgres: tournament-sync/mutationMirror.durable.e2e.spec.ts). It used to be
// enqueued only by FactoryService.executionQueue, fire-and-forget after COMMIT: a crash or a DB error between the two
// lost an acknowledged mutation, and the score, privacy-apply, privacy-backfill and draw-restore paths never mirrored.

function build(mutationMirror?: any) {
  const projectionOutbox: any = { isEnabled: false };
  const loadProfile: any = { isEnabled: false };
  return new MutationServicesService(projectionOutbox, loadProfile, undefined, undefined, mutationMirror).build();
}

describe('MutationServicesService mutation mirror', () => {
  it('hands an enabled mirror to the command', () => {
    const mirror = { isEnabled: true };
    expect(build(mirror).mutationMirror).toBe(mirror);
  });

  it('hands none when the mirror is disabled (no UPSTREAM_SERVER_URL) or absent (cloud role)', () => {
    expect(build({ isEnabled: false }).mutationMirror).toBeUndefined();
    expect(build().mutationMirror).toBeUndefined();
  });
});
