import { describe, expect, it } from 'vitest';
import type { FeedToken, Security } from '../services/sniperService';
import { CURVE_MIN_POINTS, curveVerdict, isLaunchAge, LAUNCH_MIN_POINTS, launchVerdict, top10Of } from './launchSnipe';

const NOW = 1_800_000_000_000;
const safe: Security = {
  available: true, riskScore: 0, riskLevel: 'low', flags: [], buyTaxPct: 0, sellTaxPct: 0, holders: 400, isHoneypot: false,
  mintActive: false, freezeActive: false, top10Pct: 18, lpLockedPct: 100, source: 'GoPlus',
};
const flow = { buys: 160, sells: 70, buyers: 120, sellers: 50 };

function launch(over: Partial<FeedToken> = {}): FeedToken {
  return {
    id: 'solana:n', symbol: 'NEW', name: 'New', address: 'n', chain: 'solana', pairAddress: 'p', dex: 'pumpswap',
    priceUsd: 0.0001, liquidityUsd: 40_000, marketCapUsd: 120_000, volume24hUsd: 90_000,
    change5m: 6, change1h: 30, change24h: 30, buys24h: 160, sells24h: 70, createdAt: NOW - 25 * 60_000, url: '', imageUrl: null,
    launchpad: 'pumpswap', onCurve: false, graduation: null, flow1h: flow, flow24h: flow, buyRatioPct: 70,
    holders: 400, top10Pct: 18, developer: { address: 'd', holdingPct: 1, record: { launchesSeen: 3, successes: 2, successRate: 66, avgBuyRatio: 0.6 }, verdict: 'mixed' },
    security: null,
    score: { total: 70, grade: 'B', parts: { demand: 20, developer: 10, safety: 20, liquidity: 10, momentum: 10 }, reasons: [], warnings: [], blocked: false, checked: true },
    ...over,
  };
}

describe('new launch lane', () => {
  it('buys a fresh launch that passes every safety check', () => {
    const v = launchVerdict(launch(), safe, { now: NOW });
    expect(v.reasons).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.points).toBeGreaterThanOrEqual(LAUNCH_MIN_POINTS);
  });

  it('only looks at tokens 5 to 60 minutes old', () => {
    expect(isLaunchAge(launch(), NOW)).toBe(true);
    expect(isLaunchAge(launch({ createdAt: NOW - 2 * 3600_000 }), NOW)).toBe(false);
    expect(launchVerdict(launch({ createdAt: NOW - 2 * 60_000 }), safe, { now: NOW }).reasons.join()).toMatch(/too new/);
    expect(launchVerdict(launch({ createdAt: null }), safe, { now: NOW }).reasons.join()).toMatch(/unknown/);
  });

  it('treats every missing safety reading as a fail', () => {
    expect(launchVerdict(launch(), null, { now: NOW }).reasons.join()).toMatch(/not checked/);
    expect(launchVerdict(launch(), { ...safe, mintActive: null }, { now: NOW }).reasons.join()).toMatch(/Mint authority/);
    expect(launchVerdict(launch(), { ...safe, freezeActive: undefined }, { now: NOW }).reasons.join()).toMatch(/Freeze authority/);
    expect(launchVerdict(launch(), { ...safe, lpLockedPct: null }, { now: NOW }).reasons.join()).toMatch(/Liquidity lock/);
    expect(launchVerdict(launch({ top10Pct: null }), { ...safe, top10Pct: null }, { now: NOW }).reasons.join()).toMatch(/Holder spread/);
  });

  it('refuses the common rug signs', () => {
    expect(launchVerdict(launch(), { ...safe, mintActive: true }, { now: NOW }).ok).toBe(false);
    expect(launchVerdict(launch(), { ...safe, sellTaxPct: 5 }, { now: NOW }).reasons.join()).toMatch(/tax/);
    expect(launchVerdict(launch({ top10Pct: 55 }), safe, { now: NOW }).reasons.join()).toMatch(/Top 10/);
    expect(launchVerdict(launch(), { ...safe, lpLockedPct: 40 }, { now: NOW }).reasons.join()).toMatch(/burned or locked/);
    const greedy = launch({ developer: { address: 'd', holdingPct: 12, record: { launchesSeen: 0, successes: 0, successRate: null, avgBuyRatio: null }, verdict: 'first' } });
    expect(launchVerdict(greedy, safe, { now: NOW }).reasons.join()).toMatch(/Developer still holds/);
    const bots = { buys: 950, sells: 20, buyers: 15, sellers: 10 };
    expect(launchVerdict(launch({ flow1h: bots, flow24h: bots }), safe, { now: NOW }).reasons.join()).toMatch(/bots/);
    expect(launchVerdict(launch({ change5m: 80 }), safe, { now: NOW }).reasons.join()).toMatch(/spike/);
  });

  it('needs no liquidity lock while the token is still on its bonding curve', () => {
    const curve = launch({ onCurve: true, graduation: { percent: 40, completed: false }, liquidityUsd: 0, marketCapUsd: 30_000 });
    expect(launchVerdict(curve, { ...safe, lpLockedPct: null }, { now: NOW }).ok).toBe(true);
    expect(launchVerdict({ ...curve, graduation: { percent: 3, completed: false } } as FeedToken, safe, { now: NOW }).reasons.join()).toMatch(/bonding curve/);
  });
});

describe('pre bond lane', () => {
  const curve = launch({
    dex: 'pump-fun', launchpad: 'pump-fun', onCurve: true, graduation: { percent: 45, completed: false },
    liquidityUsd: 0, marketCapUsd: 25_000, createdAt: NOW - 3 * 3600_000,
  });

  const with_ = (over: Partial<FeedToken>): FeedToken => ({ ...curve, ...over });

  it('buys a curve token with steady progress, many buyers and a clean contract', () => {
    const v = curveVerdict(curve, { ...safe, lpLockedPct: null }, { now: NOW });
    expect(v.reasons).toEqual([]);
    expect(v.points).toBeGreaterThanOrEqual(CURVE_MIN_POINTS);
  });

  it('skips curves stuck near the start or about to finish, and graduated tokens', () => {
    expect(curveVerdict(with_({ graduation: { percent: 4, completed: false } }), safe, { now: NOW }).reasons.join()).toMatch(/Only 4%/);
    expect(curveVerdict(with_({ graduation: { percent: 95, completed: false } }), safe, { now: NOW }).reasons.join()).toMatch(/most of the run/);
    expect(curveVerdict(with_({ onCurve: false }), safe, { now: NOW }).reasons.join()).toMatch(/Not on a bonding curve/);
  });

  it('needs real buyers, spread holders and a small developer share', () => {
    const few = { buys: 60, sells: 30, buyers: 8, sellers: 5 };
    expect(curveVerdict(with_({ flow1h: few, flow24h: few }), safe, { now: NOW }).reasons.join()).toMatch(/different buyers/);
    expect(curveVerdict(with_({ top10Pct: 60 }), safe, { now: NOW }).reasons.join()).toMatch(/Top 10/);
    expect(curveVerdict(with_({ holders: null }), { ...safe, holders: null }, { now: NOW }).reasons.join()).toMatch(/Holder count/);
    expect(curveVerdict(curve, null, { now: NOW }).reasons.join()).toMatch(/not checked/);
  });
});

describe('liquidity lock', () => {
  it('counts a Pump.fun coin on its PumpSwap pool as burned, and no other PumpSwap pool', () => {
    const pumpCoin = launch({ address: 'Abcpump', dex: 'pumpswap' });
    expect(launchVerdict(pumpCoin, { ...safe, lpLockedPct: 0 }, { now: NOW }).ok).toBe(true);
    const other = launch({ address: 'Abcxyz', dex: 'pumpswap' });
    expect(launchVerdict(other, { ...safe, lpLockedPct: 0 }, { now: NOW }).reasons.join()).toMatch(/burned or locked/);
  });
});

describe('holder spread on a bonding curve', () => {
  it('leaves the curve itself out of the top 10', () => {
    const onCurve = launch({ onCurve: true, graduation: { percent: 70, completed: false }, top10Pct: null });
    const shares = [42, 4, 3, 3, 2, 2, 2, 1, 1, 1];
    expect(top10Of(onCurve, { ...safe, top10Pct: 61, topHolderPcts: shares })).toBe(19);
    const pool = launch({ top10Pct: null });
    expect(top10Of(pool, { ...safe, top10Pct: 61, topHolderPcts: shares })).toBe(61);
  });
});
