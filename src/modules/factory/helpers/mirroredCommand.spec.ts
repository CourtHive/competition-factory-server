import { mirroredCommandIdentity, mirrorForwardingKeyIds } from './mirroredCommand';
import { BadRequestException, ForbiddenException } from '@nestjs/common';

const env = { MUTATION_MIRROR_KEY_IDS: 'key-other, key-mirror' };
const mirrorKey = { auditSource: { type: 'provider-key', keyId: 'key-mirror' } };
const forwarded = { commandId: 'client-key-0001', actor: 'user-1', fingerprint: 'a'.repeat(64) };

describe('mirroredCommandIdentity', () => {
  it('reads nothing from a body that forwards nothing', () => {
    expect(mirroredCommandIdentity({ methods: [] }, {}, env)).toBeUndefined();
  });

  it('receipts a listed mirror key under the forwarded actor and key', () => {
    expect(mirroredCommandIdentity({ mirroredCommand: forwarded }, mirrorKey, env)).toEqual({
      commandId: 'client-key-0001',
      commandActor: 'user-1',
      commandFingerprint: 'a'.repeat(64),
    });
  });

  it.each([
    ['a user token', { user: { userId: 'u' } }, env],
    ['an unlisted provider key', { auditSource: { type: 'provider-key', keyId: 'key-unknown' } }, env],
    ['a listed key with forwarding unset', mirrorKey, {}],
  ])('refuses %s, never ignores the identity', (_label, req, environment) => {
    expect(() => mirroredCommandIdentity({ mirroredCommand: forwarded }, req, environment)).toThrow(ForbiddenException);
  });

  it('refuses a body that also carries its own commandId', () => {
    expect(() =>
      mirroredCommandIdentity({ mirroredCommand: forwarded, commandId: 'client-key-0002' }, mirrorKey, env),
    ).toThrow(BadRequestException);
  });

  it.each([
    { ...forwarded, commandId: 'short' },
    { ...forwarded, actor: '' },
    { ...forwarded, actor: 'x'.repeat(257) },
    { ...forwarded, fingerprint: 'not-a-hash' },
    null,
  ])('refuses a malformed identity %#', (identity) => {
    expect(() => mirroredCommandIdentity({ mirroredCommand: identity }, mirrorKey, env)).toThrow(BadRequestException);
  });

  it('parses the trusted key list, trimming and dropping blanks', () => {
    expect([...mirrorForwardingKeyIds({ MUTATION_MIRROR_KEY_IDS: ' a, ,b ' })]).toEqual(['a', 'b']);
    expect(mirrorForwardingKeyIds({}).size).toBe(0);
  });
});
