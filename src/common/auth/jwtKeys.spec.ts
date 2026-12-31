import { generateKeyPairSync } from 'crypto';

import {
  algorithmForKey,
  getJwks,
  getVerificationEntry,
  hasAsymmetricKeys,
  isAsymmetricAlgorithm,
  resetKeyCacheForTests,
} from './jwtKeys';

describe('jwtKeys (public key material + JWKS)', () => {
  const origEnv = { ...process.env };

  function setKeys(current?: { pem: string; kid: string }, previous?: { pem: string; kid: string }) {
    delete process.env.JWT_PUBLIC_KEY;
    delete process.env.JWT_KID;
    delete process.env.JWT_PUBLIC_KEY_PREVIOUS;
    delete process.env.JWT_KID_PREVIOUS;
    if (current) {
      process.env.JWT_PUBLIC_KEY = current.pem;
      process.env.JWT_KID = current.kid;
    }
    if (previous) {
      process.env.JWT_PUBLIC_KEY_PREVIOUS = previous.pem;
      process.env.JWT_KID_PREVIOUS = previous.kid;
    }
    resetKeyCacheForTests();
  }

  function makeKey(namedCurve = 'P-256'): string {
    return generateKeyPairSync('ec', { namedCurve }).publicKey.export({
      type: 'spki',
      format: 'pem',
    }) as string;
  }

  afterEach(() => {
    process.env = { ...origEnv };
    resetKeyCacheForTests();
  });

  it('reports no asymmetric keys and an empty JWKS when unconfigured', () => {
    setKeys(undefined);
    expect(hasAsymmetricKeys()).toBe(false);
    expect(getJwks()).toEqual({ keys: [] });
    expect(getVerificationEntry('anything')).toBeNull();
  });

  it('publishes the current public key as a JWK and resolves it by kid', () => {
    setKeys({ pem: makeKey(), kid: 'kid-current' });
    expect(hasAsymmetricKeys()).toBe(true);
    const { keys } = getJwks();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ kid: 'kid-current', kty: 'EC', use: 'sig', alg: 'ES256', crv: 'P-256' });
    expect(getVerificationEntry('kid-current')).toMatchObject({ kid: 'kid-current', alg: 'ES256' });
  });

  it('publishes current + previous keys during rotation and resolves both', () => {
    setKeys({ pem: makeKey(), kid: 'kid-new' }, { pem: makeKey(), kid: 'kid-old' });
    const { keys } = getJwks();
    expect(keys.map((k) => k.kid)).toEqual(['kid-new', 'kid-old']);
    expect(getVerificationEntry('kid-new')).not.toBeNull();
    expect(getVerificationEntry('kid-old')).not.toBeNull();
  });

  it('never exposes private material in the JWK (public only)', () => {
    setKeys({ pem: makeKey(), kid: 'kid-current' });
    // 'd' is the EC private scalar — must be absent from a published JWK.
    expect(getJwks().keys[0]).not.toHaveProperty('d');
  });

  it('returns null for an unknown or absent kid', () => {
    setKeys({ pem: makeKey(), kid: 'kid-current' });
    expect(getVerificationEntry('nope')).toBeNull();
    expect(getVerificationEntry(undefined)).toBeNull();
  });

  it('labels each key with the method its curve calls for', () => {
    setKeys({ pem: makeKey('P-384'), kid: 'kid-384' }, { pem: makeKey('P-256'), kid: 'kid-256' });
    expect(getJwks().keys.map((k) => [k.kid, k.crv, k.alg])).toEqual([
      ['kid-384', 'P-384', 'ES384'],
      ['kid-256', 'P-256', 'ES256'],
    ]);
    expect(getVerificationEntry('kid-384')?.alg).toBe('ES384');
    expect(getVerificationEntry('kid-256')?.alg).toBe('ES256');
    expect(getJwks().keys[0]).not.toHaveProperty('d');
  });

  it('leaves out a key of a shape that is not accepted, and keeps the accepted one beside it', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
    setKeys({ pem: makeKey('P-521'), kid: 'kid-521' }, { pem: makeKey('P-256'), kid: 'kid-256' });
    expect(getJwks().keys.map((k) => k.kid)).toEqual(['kid-256']);
    expect(getVerificationEntry('kid-521')).toBeNull();

    setKeys({ pem: rsa as string, kid: 'kid-rsa' });
    expect(hasAsymmetricKeys()).toBe(false);
    expect(getJwks()).toEqual({ keys: [] });
  });

  it('reads the method off a key, private or public, and off nothing else', () => {
    const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    expect([algorithmForKey(p256.privateKey), algorithmForKey(p256.publicKey)]).toEqual(['ES256', 'ES256']);
    expect([algorithmForKey(p384.privateKey), algorithmForKey(p384.publicKey)]).toEqual(['ES384', 'ES384']);
    expect(algorithmForKey(generateKeyPairSync('ec', { namedCurve: 'P-521' }).publicKey)).toBeUndefined();
    expect(algorithmForKey(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey)).toBeUndefined();
    expect(algorithmForKey(generateKeyPairSync('ed25519').publicKey)).toBeUndefined();
    expect(algorithmForKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey)).toBeUndefined();

    expect(['ES256', 'ES384'].map(isAsymmetricAlgorithm)).toEqual([true, true]);
    expect(['ES512', 'RS256', 'PS256', 'HS256', 'EdDSA', 'none', ''].map(isAsymmetricAlgorithm)).toEqual(
      Array(7).fill(false),
    );
  });
});
