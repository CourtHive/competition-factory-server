import { createPublicKey, type KeyObject } from 'crypto';
import { Logger } from '@nestjs/common';

/**
 * Asymmetric PUBLIC key material for the JWT signing-authority decoupling
 * (Phase 1 — see Mentat/planning/JWT_SIGNING_AUTHORITY_DECOUPLING.md).
 *
 * Neutral verify-side infra: the mutation server keeps verifying tokens after
 * the account tree lifts out, so the verify primitive + its public keys live
 * outside `account/`. The private signing key is signer-side (added with the
 * Step 3 signer flip, under `account/`).
 *
 * During the dual-accept migration the asymmetric material is OPTIONAL — when
 * the env vars are absent, `getVerificationEntry`/`getJwks` report "no asym
 * keys" and callers fall back to the legacy HS256 path. This keeps isolated dev
 * (no keys) working and makes the verifier-first rollout a no-op until keys are
 * provisioned.
 *
 * Env:
 *   JWT_KID, JWT_PUBLIC_KEY               — current verify key (PEM SPKI)
 *   JWT_KID_PREVIOUS, JWT_PUBLIC_KEY_PREVIOUS — previous key kept during rotation (optional)
 */

/**
 * The signing methods an asymmetric key may use. The method always follows the
 * KEY: the signer reads it off its private key, a verifier reads it off the
 * public key it found by `kid`. It is never taken from the token, so a token
 * cannot choose how it is checked.
 *
 * One row per accepted key shape. A key of any other shape is refused: it signs
 * nothing, is left out of the JWKS and verifies nothing.
 */
export type AsymmetricAlgorithm = 'ES256' | 'ES384';

const ALGORITHM_BY_EC_CURVE = new Map<string, AsymmetricAlgorithm>([
  ['prime256v1', 'ES256'],
  ['secp384r1', 'ES384'],
]);

const ASYMMETRIC_ALGORITHMS: readonly string[] = [...ALGORITHM_BY_EC_CURVE.values()];

/** The accepted key shapes in words, for a refusal message. */
export const ACCEPTED_KEYS = 'EC P-256 (ES256) and EC P-384 (ES384)';

/** The method `key` signs and verifies with, or undefined when its shape is not accepted. */
export function algorithmForKey(key: KeyObject): AsymmetricAlgorithm | undefined {
  if (key.asymmetricKeyType !== 'ec') return undefined;
  return ALGORITHM_BY_EC_CURVE.get(key.asymmetricKeyDetails?.namedCurve ?? '');
}

/** Whether `alg` names a method some accepted key shape uses. */
export function isAsymmetricAlgorithm(alg: string): alg is AsymmetricAlgorithm {
  return ASYMMETRIC_ALGORITHMS.includes(alg);
}

/** A key's shape in words ("ec secp521r1", "rsa"), for a refusal message. Never key material. */
export function describeKey(key: KeyObject): string {
  const curve = key.asymmetricKeyDetails?.namedCurve;
  return [key.asymmetricKeyType ?? key.type, curve].filter(Boolean).join(' ');
}

export interface PublicKeyEntry {
  kid: string;
  key: KeyObject;
  /** The one method this key verifies, read off the key. */
  alg: AsymmetricAlgorithm;
  /** JWK form (public) for the JWKS endpoint. */
  jwk: Record<string, unknown>;
}

const logger = new Logger('JwtKeys');

let cachedPublic: PublicKeyEntry[] | undefined;

function toEntry(pem: string | undefined, kid: string | undefined): PublicKeyEntry | null {
  if (!pem || !kid) return null;
  // PEM-in-env commonly arrives with literal "\n" escapes (single-line env
  // values) rather than real newlines; normalise so `createPublicKey` accepts
  // either form. Real-newline PEMs are unaffected.
  const key = createPublicKey(pem.replace(/\\n/g, '\n'));
  const alg = algorithmForKey(key);
  if (!alg) {
    // Fail closed, and say so once: the entries are memoized, so this is one
    // line per start, not one per request.
    logger.warn(
      `public key "${kid}" is ${describeKey(key)}; accepted: ${ACCEPTED_KEYS}. Tokens naming it are refused.`,
    );
    return null;
  }
  const jwk = { ...key.export({ format: 'jwk' }), kid, use: 'sig', alg };
  return { kid, key, alg, jwk };
}

/** Ordered current-then-previous public keys present in the environment. */
export function getPublicKeys(): PublicKeyEntry[] {
  if (cachedPublic !== undefined) return cachedPublic;
  const entries = [
    toEntry(process.env.JWT_PUBLIC_KEY, process.env.JWT_KID),
    toEntry(process.env.JWT_PUBLIC_KEY_PREVIOUS, process.env.JWT_KID_PREVIOUS),
  ].filter((e): e is PublicKeyEntry => e !== null);
  cachedPublic = entries;
  return entries;
}

/** Resolve the public key matching `kid`, with its method, or null (fail-closed at the caller). */
export function getVerificationEntry(kid: string | undefined): PublicKeyEntry | null {
  if (!kid) return null;
  return getPublicKeys().find((e) => e.kid === kid) ?? null;
}

/** Whether any asymmetric verify key is configured (gates the asym branch). */
export function hasAsymmetricKeys(): boolean {
  return getPublicKeys().length > 0;
}

/** JWKS document for `GET /.well-known/jwks.json`. Empty `keys` when unconfigured. */
export function getJwks(): { keys: Record<string, unknown>[] } {
  return { keys: getPublicKeys().map((e) => e.jwk) };
}

/** Test-only: clears the memoized key material so env changes take effect. */
export function resetKeyCacheForTests(): void {
  cachedPublic = undefined;
}
