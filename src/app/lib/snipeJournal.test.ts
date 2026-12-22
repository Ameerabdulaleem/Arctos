import { describe, expect, it } from 'vitest';
import {
  closeFinished, DEFAULT_TUNING, laneStats, MIN_TRADES_TO_SUGGEST, sanitizeJournal, sanitizeTuning, suggestTuning,
  type EntryFeatures, type JournalEntry,
} from './snipeJournal';

const NOW = 1_800_000_000_000;
const features = (over: Partial<EntryFeatures> = {}): EntryFeatures => ({
  chain: 'solana', dex: 'pump-fun', onCurve: true, trending: false, ageMin: 30, liquidityUsd: 0, marketCapUsd: 20_000,
  turnover: null, change5m: 2, change1h: 10, buySharePct: 65, trades: 200, buyers: 90, holders: 150, top10Pct: 20,
  devHoldingPct: 2, devVerdict: 'mixed', riskScore: 0, lpLockedPct: null, curvePct: 40, points: 60, ...over,
});
let n = 0;
const entry = (over: Partial<JournalEntry> = {}): JournalEntry => {
  n += 1;
  return {
    id: n.toString(16).padStart(12, '0'), key: `solana:t${n}`, symbol: 'T', lane: 'curve', mode: 'paper', openedAt: NOW - 3600_000,
    entryPrice: 0.001, sizeUsd: 10, features: features(), rules: 'lanes-v1', ...over,
  };
};

describe('snipe journal', () => {
  it('finishes a snipe from its sales once the position is gone', () => {
    const e = entry({ key: 'solana:a' });
    const fills = [
      { key: 'solana:a', side: 'sell' as const, qty: 5, time: NOW - 1000, realizedPnlUsd: 1.5, note: 'Take profit 1 hit' },
      { key: 'solana:a', side: 'sell' as const, qty: 5, time: NOW, realizedPnlUsd: -0.5, note: 'Time limit reached' },
    ];
    expect(closeFinished([e], new Set(['solana:a']), fills, NOW).changed).toBe(false);
    const { list } = closeFinished([e], new Set(), fills, NOW);
    expect(list[0]).toMatchObject({ closedAt: NOW, exitRule: 'Time limit reached', pnlUsd: 1, pnlPct: 10 });
  });

  it('counts finished trades only, per lane', () => {
    const list = [entry({ closedAt: NOW, pnlUsd: 2, pnlPct: 20 }), entry({ closedAt: NOW, pnlUsd: -1, pnlPct: -10 }), entry()];
    expect(laneStats(list)).toEqual([{ lane: 'curve', finished: 2, wins: 1, winRatePct: 50, pnlUsd: 1, avgPnlPct: 5 }]);
  });

  it('suggests nothing until there are enough finished trades', () => {
    const few = Array.from({ length: MIN_TRADES_TO_SUGGEST - 1 }, () => entry({ closedAt: NOW, pnlUsd: 1, pnlPct: 10 }));
    expect(suggestTuning(few, DEFAULT_TUNING)).toEqual([]);
  });

  it('suggests a tighter limit when one side clearly wins more', () => {
    // Trades with a high share of buys mostly won; the rest mostly lost.
    const list = [
      ...Array.from({ length: 20 }, (_, i) => entry({ closedAt: NOW, pnlUsd: i < 16 ? 1 : -1, features: features({ buySharePct: 75 + (i % 5) }) })),
      ...Array.from({ length: 20 }, (_, i) => entry({ closedAt: NOW, pnlUsd: i < 5 ? 1 : -1, features: features({ buySharePct: 56 + (i % 5) }) })),
    ];
    const s = suggestTuning(list, DEFAULT_TUNING).find((x) => x.setting === 'minBuySharePct');
    expect(s).toBeDefined();
    expect(s!.value).toBeGreaterThan(DEFAULT_TUNING.minBuySharePct);
    expect(s!.winRatePct).toBeGreaterThan(s!.otherWinRatePct);
  });

  it('reads stored data defensively', () => {
    expect(sanitizeJournal([{ id: 'zz', key: 'x' }, null, 'junk'])).toEqual([]);
    const good = entry();
    expect(sanitizeJournal([good])[0].id).toBe(good.id);
    expect(sanitizeTuning({ minBuySharePct: 70, maxTop10Pct: 999, minHolders: 'x' })).toEqual({ minBuySharePct: 70 });
  });
});
