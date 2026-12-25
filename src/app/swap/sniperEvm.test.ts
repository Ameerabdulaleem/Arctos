import { beforeEach, describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}


/** Encrypts bytes the way wallets were sealed before the round count was stored: 310,000 rounds. */
async function legacySeal(password: string, bytes: Uint8Array): Promise<{ salt: string; iv: string; data: string }> {
  const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310_000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes as BufferSource));
  return { salt: b64(salt), iv: b64(iv), data: b64(data) };
}

describe('EVM sniper wallet', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', new MemoryStorage());
  });

  const load = async () => ({ evm: await import('./sniperEvm'), sol: await import('./sniperWallet') });

  it('creates an encrypted wallet whose exported key controls its address', async () => {
    const { evm } = await load();
    await expect(evm.createEvmSniperWallet('short')).rejects.toThrow(/at least/);
    const made = await evm.createEvmSniperWallet('correct horse');
    expect(made.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(privateKeyToAccount(made.secret as `0x${string}`).address).toBe(made.address);
    // Nothing secret is stored in the clear.
    const stored = localStorage.getItem('arctos_sniper_evm_v1') ?? '';
    expect(stored).not.toContain(made.secret.slice(2));
    expect(evm.evmSniperInfo()?.unlocked).toBe(true);
    await expect(evm.createEvmSniperWallet('correct horse')).rejects.toThrow(/already exists/);
  });

  it('locks, refuses a wrong password, and unlocks with the right one', async () => {
    const { evm } = await load();
    const made = await evm.createEvmSniperWallet('correct horse');
    evm.lockEvmSniper();
    expect(evm.evmSniperAddress()).toBeNull();
    await expect(evm.unlockEvmSniper('wrong password')).rejects.toThrow(/Wrong password/);
    await evm.unlockEvmSniper('correct horse');
    expect(evm.evmSniperAddress()).toBe(made.address);
    expect(await evm.exportEvmSniperSecret('correct horse')).toBe(made.secret);
  });

  it('uses the Solana sniper wallet password, so one password unlocks both', async () => {
    const { evm, sol } = await load();
    await sol.createSniperWallet('solana password');
    await expect(evm.createEvmSniperWallet('another password')).rejects.toThrow(/same password/);
    const made = await evm.createEvmSniperWallet('solana password');
    expect(made.address).toMatch(/^0x/);
  });

  it('keeps back enough for fees on each chain', async () => {
    const { evm } = await load();
    const bsc = evm.SNIPER_EVM_CHAINS.find((c) => c.key === 'bsc');
    expect(bsc).toBeTruthy();
    expect(evm.evmReserve(bsc!)).toBe(2_000_000_000_000_000n);
  });

  it('keeps opening a key sealed the old way, and seals it again at 600,000 rounds', async () => {
    const key = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
    const address = privateKeyToAccount(key).address;
    const bytes = Uint8Array.from(key.slice(2).match(/../g)!.map((x) => parseInt(x, 16)));
    const sealed = await legacySeal('old wallet password', bytes);
    localStorage.setItem('arctos_sniper_evm_v1', JSON.stringify({ v: 1, address, ...sealed, createdAt: 1, backedUp: true }));
    const { evm } = await load();
    await evm.unlockEvmSniper('old wallet password');
    const stored = JSON.parse(localStorage.getItem('arctos_sniper_evm_v1') ?? '{}');
    expect(stored.rounds).toBe(600_000);
    expect(stored.address).toBe(address);
    evm.lockEvmSniper();
    expect(await evm.exportEvmSniperSecret('old wallet password')).toBe(key);
  }, 30_000);

});
