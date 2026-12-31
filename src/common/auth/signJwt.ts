import { createPrivateKey, type KeyObject } from 'crypto';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';

import { ACCEPTED_KEYS, algorithmForKey, describeKey } from './jwtKeys';

/**
 * Asymmetric token signer for the signing-authority decoupling
 * (Mentat/planning/JWT_SIGNING_AUTHORITY_DECOUPLING.md, step 3).
 *
 * Signing is the signer-side half of the migration. It is **flag-gated**: the
 * server keeps minting legacy HS256 tokens until `JWT_SIGN_ES256=true` AND a
 * private key is present. This decouples *deploying the code* from *flipping
 * the signer* — deploy ships with the flag off (no behavior change), then the
 * cutover is a single env toggle (instantly reversible), by which point every
 * verifier already dual-accepts ES256.
 *
 * The method follows the key: a P-256 key signs ES256, a P-384 key signs ES384
 * (`algorithmForKey`). The flag keeps its name, `JWT_SIGN_ES256`, because
 * deployments already set it; it turns on signing with the configured key
 * whatever its curve.
 *
 * All mint sites route through `signJwt` so the algorithm decision lives in one
 * place. Currently neutral (in-process on the mutation server); when the
 * account tree lifts out to AMS, the signer + private key relocate there and
 * the mutation server stops signing entirely (verify-only).
 *
 * NOTE on key passing: the global `JwtModule` is registered with an HS `secret`,
 * which `@nestjs/jwt`'s `getSecretKey` resolves before `options.privateKey`, so
 * a `privateKey` option is shadowed. The private key is therefore passed
 * via the `secret` option (jsonwebtoken treats it as secretOrPrivateKey) —
 * verified empirically, symmetric with the verify side.
 */

let cachedSigningKey: { kid: string; key: KeyObject } | null | undefined;

/** Current signing key (private) + its `kid`, or null when unset. */
export function getSigningKey(): { kid: string; key: KeyObject } | null {
  if (cachedSigningKey !== undefined) return cachedSigningKey;
  const pem = process.env.JWT_PRIVATE_KEY;
  const kid = process.env.JWT_KID;
  if (!pem || !kid) {
    cachedSigningKey = null;
    return null;
  }
  try {
    cachedSigningKey = { kid, key: createPrivateKey(pem.replace(/\\n/g, '\n')) };
  } catch {
    cachedSigningKey = null;
  }
  return cachedSigningKey;
}

/** Asymmetric signing is active only when explicitly enabled AND a signing key is present. */
export function isAsymmetricSigningEnabled(): boolean {
  return process.env.JWT_SIGN_ES256 === 'true' && getSigningKey() !== null;
}

/**
 * Sign a JWT. When asymmetric signing is enabled, signs with the private key,
 * the method that key calls for and a `kid` header; otherwise signs HS256 with
 * the instance secret (unchanged legacy behavior). Signing options (e.g.
 * `expiresIn`) pass through.
 *
 * A key whose shape is not accepted throws here. It must never fall through to
 * the HS256 branch: a deployment that configured a signing key gets that key's
 * tokens or an error, not a quiet downgrade.
 */
export async function signJwt(jwtService: JwtService, payload: object, options: JwtSignOptions = {}): Promise<string> {
  const signing = isAsymmetricSigningEnabled() ? getSigningKey() : null;
  if (signing) {
    const algorithm = algorithmForKey(signing.key);
    if (!algorithm) {
      throw new Error(`JWT_PRIVATE_KEY is ${describeKey(signing.key)}; accepted: ${ACCEPTED_KEYS}`);
    }
    return jwtService.signAsync(payload, {
      ...options,
      secret: signing.key as any,
      algorithm,
      keyid: signing.kid,
    });
  }
  return jwtService.signAsync(payload, options);
}

/** Test-only: clears the memoized signing key so env changes take effect. */
export function resetSigningKeyCacheForTests(): void {
  cachedSigningKey = undefined;
}
