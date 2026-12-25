// Older builds of Arctos kept account passwords in plain text on the device. This turns every
// such record into a salted hash at once, the first time the app loads, and deletes the plain
// text, so it no longer waits for the person to sign in again.

import { hashPassword, type PasswordRecord } from './passwordHash';

export interface StoredAccount extends PasswordRecord {
  createdAt: string;
}

/**
 * Hashes each plain text password in `legacy` into `accounts` (an account that already has a
 * hash is kept as it is). Returns the accounts to store; the legacy record can then be removed.
 */
export async function hashLegacyAccounts(
  legacy: Record<string, { password?: unknown }>,
  accounts: Record<string, StoredAccount>,
  hash: (password: string) => Promise<PasswordRecord> = hashPassword,
): Promise<Record<string, StoredAccount>> {
  const out = { ...accounts };
  for (const [email, record] of Object.entries(legacy)) {
    if (out[email] || typeof record?.password !== 'string' || record.password.length === 0) continue;
    out[email] = { ...(await hash(record.password)), createdAt: new Date().toISOString() };
  }
  return out;
}
