import { mocksEngine, tournamentEngine } from 'competition-factory';
import { executionQueue } from './executionQueue';

import type { TournamentStorageService } from 'src/storage/tournament-storage.service';

/**
 * WHAT IS RECORDED, BROADCAST AND MIRRORED IS WHAT WAS SENT (P69). The engine keeps some objects it is given:
 * `addDrawDefinition` stores the caller's `drawDefinition` in the record, so every later write to that draw in the same
 * queue (`attachPolicies`, positions, the factory stamp) lands in the caller's object. The audit row, the broadcast to
 * other desks (`payload.methods` / `appliedMethods`) and the mirror all read the request's `methods` after the queue
 * ran. Before the engine ran on a copy, a desk receiving the broadcast replayed `addDrawDefinition` with the policy
 * already inside, so its own `attachPolicies` refused (ERR_EXISTING_POLICY_TYPE) and the desk went stale.
 */

const { tournamentRecord: template } = mocksEngine.generateTournamentRecord({
  eventProfiles: [{ eventId: 'e-p69', participantsProfile: { participantsCount: 8 } }],
});
const tournamentId = template.tournamentId;

// a draw the caller built itself, carrying no policies: what an integrator's draw builder sends
tournamentEngine.setState(structuredClone(template));
const generated = tournamentEngine.generateDrawDefinition({ eventId: 'e-p69', drawSize: 8, drawId: 'd-p69' });
if (!generated.drawDefinition) throw new Error('fixture: drawDefinition was not generated');
const drawDefinition: any = generated.drawDefinition;
delete drawDefinition.appliedPolicies;
drawDefinition.extensions = (drawDefinition.extensions ?? []).filter((e: any) => e.name !== 'appliedPolicies');

const sent = () => [
  { method: 'addDrawDefinition', params: { eventId: 'e-p69', drawDefinition: structuredClone(drawDefinition) } },
  {
    method: 'attachPolicies',
    params: {
      drawId: 'd-p69',
      eventId: 'e-p69',
      policyDefinitions: { seeding: { validSeedPositions: { ignore: true } } },
    },
  },
];

function storage() {
  return {
    fetchTournamentRecords: vi.fn(async () => ({
      success: true,
      tournamentRecords: { [tournamentId]: structuredClone(template) },
    })),
    saveTournamentRecords: vi.fn(async () => ({ success: true })),
    modifyProviderCalendar: vi.fn(async () => ({ success: true })),
  };
}

async function run() {
  const methods = sent();
  const auditService = { recordMutation: vi.fn(async () => undefined), recordDrawDeletion: vi.fn() };
  const result: any = await executionQueue(
    { tournamentIds: [tournamentId], methods },
    undefined,
    storage() as unknown as TournamentStorageService,
    auditService as any,
  );
  return { result, methods, auditService };
}

describe('executionQueue: consumers read the methods as sent (P69)', () => {
  it('leaves the request methods, the audit row and appliedMethods as the caller sent them', async () => {
    const { result, methods, auditService } = await run();
    expect(result.success).toBe(true);

    // the request's own methods: what the HTTP broadcast and the mirror send when there is no appliedMethods
    expect(methods).toEqual(sent());
    if (result.appliedMethods) expect(result.appliedMethods).toEqual(sent());

    expect(auditService.recordMutation).toHaveBeenCalledTimes(1);
    const audited = (auditService.recordMutation.mock.calls[0] as any[])[0].methods;
    expect(audited).toEqual(sent());
  });

  it('a desk that receives the broadcast methods can apply them', async () => {
    const { methods } = await run();
    // a receiving desk: its own engine on the record as it stood before this mutation
    tournamentEngine.setState(structuredClone(template));
    const applied: any = tournamentEngine.executionQueue(structuredClone(methods), true);
    expect(applied.error?.code).toBeUndefined();
    expect(applied.success).toBe(true);
  });
});
