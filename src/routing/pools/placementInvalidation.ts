import { createClient } from 'redis';

/**
 * Placement changes announced on Redis (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §5.2, step 1). Whoever changes an
 * override row publishes; every router instance subscribes and reloads the override rows at once instead of at its
 * next refresh. The message is a hint, not the data: the rows are in Postgres, so a lost message (Redis down, a router
 * restarting) costs at most one refresh interval, and a router that reconnects reloads on its own.
 *
 * Pub/sub channels ignore the Redis database index, so the index is part of the channel name: two deployments sharing a
 * Redis server on different indexes (as the cache and the Socket.IO adapter already assume) never move each other's
 * tournaments.
 */

export const PLACEMENT_CHANNEL_PREFIX = 'cfs:routing:placement';

export interface PlacementInvalidation {
  /** Tournaments whose override row changed (a linked group: every member). */
  tournamentIds?: string[];
  /** Providers whose override row changed. */
  providerIds?: string[];
}

export function placementChannel(redisUrl: string): string {
  let db = '0';
  try {
    db = new URL(redisUrl).pathname.replace(/^\//, '') || '0';
  } catch {
    // an unparseable URL fails at connect, where it is reported
  }
  return `${PLACEMENT_CHANNEL_PREFIX}:${db}`;
}

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && !!v) : undefined;

/** A message as published, or undefined for one this router cannot read (it then reloads everything anyway). */
export function parseInvalidation(message: string): PlacementInvalidation | undefined {
  try {
    const parsed = JSON.parse(message);
    if (!parsed || typeof parsed !== 'object') return undefined;
    return { tournamentIds: strings(parsed.tournamentIds), providerIds: strings(parsed.providerIds) };
  } catch {
    return undefined;
  }
}

/** Publishes one invalidation on its own short-lived connection; resolves with the number of routers that heard it. */
export async function publishPlacementInvalidation(redisUrl: string, invalidation: PlacementInvalidation) {
  const client = createClient({ url: redisUrl });
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await client.publish(placementChannel(redisUrl), JSON.stringify(invalidation));
  } finally {
    await client.close();
  }
}

export interface PlacementSubscription {
  close(): Promise<void>;
}

export interface PlacementSubscriber {
  onInvalidation(invalidation: PlacementInvalidation | undefined): void;
  /** Called on every (re)connection: messages published while disconnected were lost, so the caller reloads. */
  onReady(): void;
  onError(error: Error): void;
}

/**
 * Subscribes to the placement channel. Never throws and never blocks startup: node-redis reconnects on its own and
 * resubscribes, and while Redis is down the router keeps its cached routes (§8).
 */
export function subscribePlacementInvalidations(
  redisUrl: string,
  subscriber: PlacementSubscriber,
): PlacementSubscription {
  const client = createClient({
    url: redisUrl,
    // Retry forever, at most every 5s: a router outlives any Redis outage.
    socket: { reconnectStrategy: (retries: number) => Math.min(250 * 2 ** retries, 5_000) },
  });
  client.on('error', (error: Error) => subscriber.onError(error));
  client.on('ready', () => subscriber.onReady());
  const channel = placementChannel(redisUrl);
  void client
    .connect()
    .then(() => client.subscribe(channel, (message: string) => subscriber.onInvalidation(parseInvalidation(message))))
    .catch((error: Error) => subscriber.onError(error));
  return {
    async close() {
      // Destroyed rather than closed while not ready: close() would wait for a connection that may never come.
      try {
        if (client.isReady) await client.close();
        else if (client.isOpen) client.destroy();
      } catch {
        try {
          client.destroy();
        } catch {
          // already closed
        }
      }
    },
  };
}
