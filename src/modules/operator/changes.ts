import { joinOperatorRoom } from '../messaging/realtime/operatorChanges';
import { ForbiddenException, HttpException } from '@nestjs/common';

// constants and types
import type { Response } from 'express';

const active = new Map<string, number>();

// Short authenticated event streams bound each admission. A fresh, guarded read always supplies view data.
export async function streamChanges(
  res: Response,
  tournamentId: string,
  actor: string,
  admitted: () => Promise<boolean>,
) {
  if (!(await admitted())) throw new ForbiddenException();
  if (res.destroyed || res.writableEnded) return;
  const count = active.get(actor) ?? 0;
  if (count >= 8) throw new HttpException('Too many streams', 429);
  active.set(actor, count + 1);
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking = false;
  let pending = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    leave();
    clearTimeout(timer);
    clearTimeout(deadline);
    const remaining = (active.get(actor) ?? 1) - 1;
    if (remaining) active.set(actor, remaining);
    else active.delete(actor);
    if (!res.destroyed && !res.writableEnded) res.end();
  };
  const send = async () => {
    timer = undefined;
    pending = false;
    checking = true;
    try {
      const allowed = await admitted();
      if (closed) return;
      if (!allowed || !res.write('data: changed\n\n')) finish();
    } catch {
      finish();
    } finally {
      checking = false;
      if (pending) wake();
    }
  };
  const wake = () => {
    if (closed) return;
    pending = true;
    if (!timer && !checking) timer = setTimeout(() => void send(), 150);
  };
  const leave = joinOperatorRoom(tournamentId, wake);
  const deadline = setTimeout(finish, 45000);
  res.once('close', finish);
  res.once('error', finish);
  res.status(200).set({
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
    'Content-Type': 'text/event-stream',
  });
  res.write('data: ready\n\n');
}
