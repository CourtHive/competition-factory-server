import { BadRequestException, ForbiddenException } from '@nestjs/common';

/**
 * A mirrored command's identity, as `POST /factory` receives it from a venue's mutation mirror.
 *
 * Command receipts are keyed `(actor, commandId)` (migration 054), and the actor is the verified caller. A venue's
 * mirror authenticates upstream with its own credential (a provider API key), so without this every mirrored command
 * would be receipted under that key: a resend could dedupe only if the mirror sent a key, and the same command a
 * scorer ALSO sent upstream directly (on 4G, under their own token) would be applied twice. The mirror therefore
 * forwards the ORIGINAL command's identity: the client's commandId (or one minted and stored with the queue row),
 * the actor the venue verified (`userId ?? sub ?? email`, the derivation this controller applies to a direct caller),
 * and the fingerprint the venue's controller hashed from the intent as sent, before stamping (the mirror carries the
 * stamped canonical methods, which would hash differently).
 *
 * Forwarding someone else's identity is a privilege. It is accepted only from a provider API key whose keyId is
 * listed in `MUTATION_MIRROR_KEY_IDS` (comma-separated; unset = nobody). From any other caller it is refused, never
 * ignored: a mirror whose key is not listed must hold its queue, not apply without a receipt. The mutation itself is
 * still authorized against the mirror's own credential; the forwarded actor only names the receipt.
 *
 * Dual-path dedupe holds when the venue and the cloud derive the same actor for the same person: a token the cloud
 * issued (hiveid), verified on both. A venue that authenticates people under ids of its own still dedupes its own
 * resends, but a direct send by the same person is receipted under a different actor.
 */
export interface MirroredCommandIdentity {
  commandId: string;
  commandActor: string;
  commandFingerprint: string;
}

const COMMAND_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;

/** The provider-key ids trusted to forward command identity, read per request. */
export function mirrorForwardingKeyIds(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(
    (env.MUTATION_MIRROR_KEY_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

/**
 * The forwarded identity to receipt this request under, or undefined when the body carries none. Throws when the body
 * carries one the caller may not forward, or one that is malformed.
 */
export function mirroredCommandIdentity(
  body: any,
  req: any,
  env: Record<string, string | undefined> = process.env,
): MirroredCommandIdentity | undefined {
  const forwarded = body?.mirroredCommand;
  if (forwarded === undefined) return undefined;

  const source = req?.auditSource;
  if (source?.type !== 'provider-key' || !source.keyId || !mirrorForwardingKeyIds(env).has(source.keyId))
    throw new ForbiddenException('This caller may not forward a command identity');
  if (body?.commandId !== undefined)
    throw new BadRequestException('A mirrored command carries its identity in mirroredCommand only');

  const { commandId, actor, fingerprint } = forwarded ?? {};
  if (
    typeof commandId !== 'string' ||
    !COMMAND_ID.test(commandId) ||
    typeof actor !== 'string' ||
    !actor ||
    actor.length > 256 ||
    typeof fingerprint !== 'string' ||
    !FINGERPRINT.test(fingerprint)
  )
    throw new BadRequestException('Invalid mirrored command identity');

  return { commandId, commandActor: actor, commandFingerprint: fingerprint };
}
