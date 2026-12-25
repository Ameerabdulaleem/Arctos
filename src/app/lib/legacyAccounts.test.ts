import { describe, expect, it } from 'vitest';
import { hashLegacyAccounts } from './legacyAccounts';
import { hashPassword, verifyPassword } from './passwordHash';

describe('plain text passwords from older builds', () => {
  const fastHash = (p: string) => hashPassword(p, 1000);

  it('become salted hashes, and the plain text is not kept', async () => {
    const out = await hashLegacyAccounts({ 'a@b.co': { password: 'hunter2hunter2' } }, {}, fastHash);
    expect(JSON.stringify(out)).not.toContain('hunter2hunter2');
    expect(await verifyPassword('hunter2hunter2', out['a@b.co'])).toBe(true);
  });

  it('never replace an account that already has a hash, and skip broken records', async () => {
    const existing = { 'a@b.co': { ...(await fastHash('new password')), createdAt: '2026-01-01T00:00:00.000Z' } };
    const out = await hashLegacyAccounts({ 'a@b.co': { password: 'old password' }, 'c@d.co': { password: 42 }, 'e@f.co': {} }, existing, fastHash);
    expect(out['a@b.co']).toBe(existing['a@b.co']);
    expect(Object.keys(out)).toEqual(['a@b.co']);
  });
});
