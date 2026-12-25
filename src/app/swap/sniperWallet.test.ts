import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { checkSigned } from './solanaSign';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function decode58(text: string): Uint8Array {
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(B58.indexOf(c));
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of text) { if (c !== '1') break; bytes.unshift(0); }
  return Uint8Array.from(bytes);
}

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}

function transfer(from: PublicKey): Uint8Array {
  const msg = new TransactionMessage({
    payerKey: from, recentBlockhash: '11111111111111111111111111111111',
    instructions: [SystemProgram.transfer({ fromPubkey: from, toPubkey: Keypair.generate().publicKey, lamports: 1000 })],
  }).compileToV0Message();
  return new VersionedTransaction(msg).serialize();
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

describe('sniper wallet', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', new MemoryStorage());
  });

  const load = () => import('./sniperWallet');

  it('creates an encrypted wallet whose backup key restores it', async () => {
    const w = await load();
    await expect(w.createSniperWallet('short')).rejects.toThrow(/at least/);
    const { address, secret } = await w.createSniperWallet('correct horse battery');
    expect(Keypair.fromSecretKey(decode58(secret)).publicKey.toBase58()).toBe(address);
    const stored = localStorage.getItem('arctos_sniper_wallet_v1') ?? '';
    expect(stored).toContain(address);
    expect(stored).not.toContain(secret);
    expect(w.sniperWalletInfo()).toMatchObject({ address, unlocked: true, backedUp: false });
    await expect(w.createSniperWallet('another password')).rejects.toThrow(/already exists/);
  }, 20_000);

  it('locks, refuses a wrong password and exports only with the right one', async () => {
    const w = await load();
    const { address, secret } = await w.createSniperWallet('correct horse battery');
    w.lockSniperWallet();
    expect(w.sniperAddress()).toBeNull();
    await expect(w.unlockSniperWallet('wrong password')).rejects.toThrow(/Wrong password/);
    await w.unlockSniperWallet('correct horse battery');
    expect(w.sniperAddress()).toBe(address);
    await expect(w.exportSniperSecret('nope nope nope')).rejects.toThrow(/Wrong password/);
    expect(await w.exportSniperSecret('correct horse battery')).toBe(secret);
  }, 30_000);

  it('signs its own transactions and refuses those of other wallets', async () => {
    const w = await load();
    const { address } = await w.createSniperWallet('correct horse battery');
    const signed = await w.signWithSniper(transfer(new PublicKey(address)));
    expect(() => checkSigned(signed, address)).not.toThrow();
    await expect(w.signWithSniper(transfer(Keypair.generate().publicKey))).rejects.toThrow(/not for the sniper wallet/);
    w.lockSniperWallet();
    await expect(w.signWithSniper(transfer(new PublicKey(address)))).rejects.toThrow(/Unlock/);
  }, 20_000);

  it('keeps opening a wallet sealed the old way, and seals it again at 600,000 rounds', async () => {
    const kp = Keypair.generate();
    const sealed = await legacySeal('old wallet password', kp.secretKey);
    localStorage.setItem('arctos_sniper_wallet_v1', JSON.stringify({ v: 1, address: kp.publicKey.toBase58(), ...sealed, createdAt: 1, backedUp: true }));
    const w = await load();
    await expect(w.unlockSniperWallet('wrong password')).rejects.toThrow(/Wrong password/);
    await w.unlockSniperWallet('old wallet password');
    const stored = JSON.parse(localStorage.getItem('arctos_sniper_wallet_v1') ?? '{}');
    expect(stored.rounds).toBe(600_000);
    expect(stored.data).not.toBe(sealed.data);
    expect(stored.address).toBe(kp.publicKey.toBase58());
    expect(stored.backedUp).toBe(true);
    // The upgraded copy opens with the same password and holds the very same key.
    w.lockSniperWallet();
    expect(decode58(await w.exportSniperSecret('old wallet password'))).toEqual(kp.secretKey);
    await w.unlockSniperWallet('old wallet password');
    expect(w.sniperAddress()).toBe(kp.publicKey.toBase58());
  }, 30_000);

  it('seals new wallets at 600,000 rounds', async () => {
    const w = await load();
    await w.createSniperWallet('correct horse battery');
    expect(JSON.parse(localStorage.getItem('arctos_sniper_wallet_v1') ?? '{}').rounds).toBe(600_000);
  }, 20_000);

});
