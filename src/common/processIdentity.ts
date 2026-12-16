import { randomUUID } from 'node:crypto';

/**
 * This CFS process's identity for in-pool placement (`src/routing/placement.ts`). A claim writes it
 * to the tournament's row (`owner_process`, migration 078) with the new owner epoch, and `GET /factory/version` returns
 * it in `PROCESS_ID_HEADER`, which is the router's health probe. A router maps the id to the process it probed, so every
 * router instance knows which process owns each active tournament and keeps it there.
 *
 * A fresh id at every start, never a configured one: a restarted process holds no grant (it claims again on its first
 * write), so the tournaments its previous run owned are placed afresh, and two processes can never share an id.
 */
export const CFS_PROCESS_ID = randomUUID();

export const PROCESS_ID_HEADER = 'x-cfs-process-id';
