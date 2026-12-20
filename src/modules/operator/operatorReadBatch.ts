import { setTimeout as wait } from 'node:timers/promises';

// constants and types
import type { TournamentStorageService } from 'src/storage/tournament-storage.service';

type Snapshot = ReturnType<TournamentStorageService['fetchTournamentRecords']>;
type Batch = { snapshot: Snapshot; readers: number };

/**
 * Share only the SELECT for a burst of match-detail requests. Close admission BEFORE starting
 * storage, so a new request can never join a read whose snapshot predates it. The map holds no
 * completed records, authorization decisions or responses. Mutation reads always bypass this path.
 */
export class OperatorReadBatch {
  private readonly pending = new Map<string, Batch>();

  snapshot(storage: TournamentStorageService, tournamentId: string): Snapshot {
    const existing = this.pending.get(tournamentId);
    if (existing && existing.readers < 32) {
      existing.readers++;
      return existing.snapshot;
    }
    const read = () => storage.fetchTournamentRecords({ tournamentId, captureRevision: true });
    if (existing || this.pending.size >= 256) return read();
    const snapshot = wait(5).then(() => {
      this.pending.delete(tournamentId);
      return read();
    });
    this.pending.set(tournamentId, { readers: 1, snapshot });
    return snapshot;
  }
}
