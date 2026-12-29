// One CFS process, one set of callbacks per tournament. Only a wake-up crosses this boundary.
// The thin client has no permission to receive the mutation queue that the TMX room replays.
type Listener = () => void;
const rooms = new Map<string, Set<Listener>>();

export function joinOperatorRoom(tournamentId: string, wake: Listener) {
  const listeners = rooms.get(tournamentId) ?? new Set<Listener>();
  rooms.set(tournamentId, listeners);
  listeners.add(wake);
  return () => {
    listeners.delete(wake);
    if (!listeners.size && rooms.get(tournamentId) === listeners) rooms.delete(tournamentId);
  };
}

export function notifyOperators(tournamentId: string) {
  rooms.get(tournamentId)?.forEach((wake) => wake());
}

/** Wake every desk of this process: a change that names no tournament, or wake-ups that may have been missed. */
export function notifyAllOperators() {
  for (const listeners of rooms.values()) listeners.forEach((wake) => wake());
}
