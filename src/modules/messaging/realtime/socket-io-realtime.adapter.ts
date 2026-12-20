import { resolveSocketIoRedisAdapterSettings } from 'src/config/app/realtime';
import { notifyOperators } from './operatorChanges';
import { Injectable, Logger } from '@nestjs/common';

import type { Namespace, Server, Socket } from 'socket.io';
import type {
  PresenceMember,
  PublishOptions,
  RealtimeChannel,
  RealtimeNamespace,
  RealtimePresence,
  RealtimePublisher,
} from './realtime.types';

/** How long a presence read waits for other processes before answering with this process's sockets. */
export const PRESENCE_READ_TIMEOUT_MS = 3_000;

// Socket.IO serverSideEmit only reaches other servers. Never send the mutation payload to this channel.
const OPERATOR_CHANGED = 'operator:tournament-changed';

type PresenceSocket = { id: string; data: any };

/** Per-connection map of room → epoch ms joined, written by the gateways via `recordRoomJoin`. */
const ROOM_JOINED_AT = 'roomJoinedAt';

/** Start a connection with no recorded room joins. */
export function initRoomJoins(socket: Socket): void {
  socket.data[ROOM_JOINED_AT] = {};
}

/** Stamp the moment `socket` joined `room`, so presence can report it. */
export function recordRoomJoin(socket: Socket, room: string): void {
  socket.data[ROOM_JOINED_AT] ??= {};
  socket.data[ROOM_JOINED_AT][room] = Date.now();
}

/**
 * Socket.IO implementation of the realtime port. Each gateway binds its
 * namespace in `afterInit`; until then a publish to that namespace cannot be
 * attempted, and is counted and logged rather than dropped silently (A2).
 *
 * Nest injects a `Namespace` into a namespaced gateway's `@WebSocketServer()`
 * even though the property is typed `Server`, so `bind` accepts either and
 * treats the value as a `Namespace`.
 */
@Injectable()
export class SocketIoRealtimeAdapter implements RealtimePublisher, RealtimePresence {
  private readonly logger = new Logger(SocketIoRealtimeAdapter.name);
  private readonly namespaces = new Map<RealtimeNamespace, Namespace>();
  private readonly droppedCounts = new Map<RealtimeNamespace, number>();

  private readonly clustered = resolveSocketIoRedisAdapterSettings().enabled;
  private readonly receiveOperatorChange = (id: unknown) => {
    if (typeof id === 'string') notifyOperators(id);
  };

  wakeOperatorPeers(tournamentId: string): void {
    if (!this.clustered) return;
    const namespace = this.namespaces.get('tmx');
    if (!namespace) return this.logger.warn('Operator change missed before transport was ready');
    try {
      namespace.serverSideEmit(OPERATOR_CHANGED, tournamentId);
    } catch {
      this.logger.warn('Operator change could not reach other workers. Desks will refresh on their next read.');
    }
  }

  bind(namespace: RealtimeNamespace, server: Server | Namespace): void {
    if (namespace === 'tmx' && this.clustered) {
      this.namespaces.get(namespace)?.off(OPERATOR_CHANGED, this.receiveOperatorChange);
      (server as Namespace).on(OPERATOR_CHANGED, this.receiveOperatorChange);
    }
    this.namespaces.set(namespace, server as Namespace);
    this.logger.log(`[realtime] /${namespace} bound`);
  }

  publish(channel: RealtimeChannel, event: string, payload: unknown, options?: PublishOptions): boolean {
    const nsp = this.namespaces.get(channel.namespace);
    if (!nsp) {
      this.recordDrop(channel, event);
      return false;
    }
    this.recordRecovery(channel.namespace);

    const target = options?.excludeConnectionId
      ? nsp.to(channel.room).except(options.excludeConnectionId)
      : nsp.to(channel.room);
    target.emit(event, payload);
    return true;
  }

  async members(channel: RealtimeChannel): Promise<PresenceMember[]> {
    const nsp = this.namespaces.get(channel.namespace);
    if (!nsp) return [];
    const sockets = await this.fetchRoomSockets(nsp, channel);
    return sockets.map((s) => ({
      connectionId: s.id,
      user: s.data?.user,
      joinedAt: s.data?.[ROOM_JOINED_AT]?.[channel.room],
    }));
  }

  /**
   * Under the Redis adapter (SOCKET_IO_REDIS_ADAPTER) `fetchSockets` asks every CFS process, and it first
   * counts them through Redis. While Redis is unreachable that count waits on the reconnect, so an
   * unbounded read would hang presence (and the admin endpoint built on it) for the whole outage. The read
   * is bounded and falls back to this process's own sockets, logged. Under the default in-memory adapter
   * `fetchSockets` is local and settles at once, so the bound never applies.
   */
  private async fetchRoomSockets(nsp: Namespace, channel: RealtimeChannel): Promise<PresenceSocket[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), PRESENCE_READ_TIMEOUT_MS);
    });
    const cluster = nsp.in(channel.room).fetchSockets();
    // The losing side of the race still settles later, and a rejection there must not be unhandled.
    cluster.catch(() => undefined);
    let reason = `no answer within ${PRESENCE_READ_TIMEOUT_MS}ms`;
    try {
      const sockets = await Promise.race([cluster, bound]);
      if (sockets) return sockets;
    } catch (err) {
      reason = (err as Error)?.message ?? String(err);
    } finally {
      clearTimeout(timer);
    }
    this.logger.warn(
      `[realtime] presence for ${channel.room} on /${channel.namespace} is this process only: ${reason}`,
    );
    return nsp.local.in(channel.room).fetchSockets();
  }

  // This process's rooms only, under either adapter: Socket.IO has no cluster-wide room listing.
  async rooms(namespace: RealtimeNamespace, prefix: string): Promise<string[]> {
    const nsp = this.namespaces.get(namespace);
    if (!nsp) return [];
    return [...nsp.adapter.rooms.keys()].filter((room) => room.startsWith(prefix));
  }

  // Throttled like AuditService.recordFailure: the first drop, then 10/100/1000, then every 50th.
  private recordDrop(channel: RealtimeChannel, event: string): void {
    const count = (this.droppedCounts.get(channel.namespace) ?? 0) + 1;
    this.droppedCounts.set(channel.namespace, count);
    const isMilestone = count === 1 || count === 10 || count === 100 || count === 1000 || count % 50 === 0;
    if (isMilestone) {
      this.logger.warn(
        `[realtime] ${event} to ${channel.room} dropped — /${channel.namespace} not bound (pre-bootstrap or mid-shutdown) (${count}x)`,
      );
    }
  }

  private recordRecovery(namespace: RealtimeNamespace): void {
    const previous = this.droppedCounts.get(namespace);
    if (!previous) return;
    this.droppedCounts.delete(namespace);
    this.logger.warn(`[realtime] /${namespace} publishing again after ${previous} dropped event(s)`);
  }
}
