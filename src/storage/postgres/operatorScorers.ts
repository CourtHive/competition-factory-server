import { ConflictException, ForbiddenException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { commandClient } from './commandTransaction';
import { PG_POOL } from './postgres.config';

// constants and types
import { PROVIDER_ADMIN, DIRECTOR } from 'src/common/constants/roles';
import type { Pool } from 'pg';

@Injectable()
export class OperatorScorers {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // The command receipt, assignment and scoring grant must all commit on the same connection.
  async assign(params: {
    tournamentId: string;
    provider: string;
    actor: string;
    creator?: string;
    email: string;
    admin: boolean;
    delegation: string;
  }) {
    const { tournamentId, provider, actor, creator, email, admin, delegation } = params;
    const client = commandClient(this.pool);
    if (!client) throw new ServiceUnavailableException();
    const member = await client.query(
      'SELECT provider_role FROM user_providers WHERE user_id=$1 AND provider_id=$2 FOR SHARE',
      [actor, provider],
    );
    if (member.rowCount !== 1 || (admin && member.rows[0].provider_role !== PROVIDER_ADMIN))
      throw new ForbiddenException();
    if (!admin) {
      const authority = await client.query(
        `SELECT grant_id FROM tournament_grants WHERE tournament_id=$1 AND provider_id=$2 AND user_id=$3
           AND capability=$4 AND scope='{}' AND (not_before IS NULL OR not_before <= clock_timestamp())
           AND (not_after IS NULL OR not_after > clock_timestamp()) FOR SHARE`,
        [tournamentId, provider, actor, delegation],
      );
      if (actor !== creator || !authority.rowCount) throw new ForbiddenException();
    }
    const subjects = await client.query(
      `SELECT u.user_id, p.provider_role FROM users u JOIN user_providers p ON p.user_id=u.user_id
       WHERE lower(u.email)=$1 AND p.provider_id=$2 FOR UPDATE OF p, u`,
      [email, provider],
    );
    const subject = subjects.rows[0]?.user_id;
    // One generic refusal. Never disclose whether an address belongs to a different provider.
    const refuse = () => new ConflictException('Cannot assign this member. Review membership and existing access.');
    if (
      subjects.rowCount !== 1 ||
      !subject ||
      subject === actor ||
      subject === creator ||
      subjects.rows[0].provider_role !== DIRECTOR
    )
      throw refuse();
    const keys = [tournamentId, subject];
    const existing = await client.query(
      'SELECT 1 FROM tournament_grants WHERE tournament_id=$1 AND user_id=$2 LIMIT 1',
      keys,
    );
    if (existing.rowCount) throw refuse();
    const values = [...keys, provider, actor];
    const assignment = await client.query(
      `INSERT INTO tournament_assignments (tournament_id,user_id,provider_id,granted_by,assignment_role)
       VALUES ($1,$2,$3,$4,'SCORER') ON CONFLICT (tournament_id,user_id) DO NOTHING`,
      values,
    );
    if (assignment.rowCount !== 1) throw refuse();
    await client.query(
      `INSERT INTO tournament_grants (tournament_id,user_id,provider_id,granted_by,capability)
       VALUES ($1,$2,$3,$4,'canEnterScores')`,
      values,
    );
  }
}
