// The snipe journal: every snipe with the settings and token details it was bought on, and how it
// ended. It is kept in this browser and copied to the data service, so the sniper's win rate is
// measured from finished trades only and the automatic filter can be tuned toward what wins.
// Suggested changes never apply themselves: each waits for the user to press Apply.

import type { FeedToken, Security, SniperToken } from '../services/sniperService';
import { top10Of } from './launchSnipe';

export type JournalLane = 'launch' | 'curve' | 'smart' | 'filters' | 'manual';

/** What the token looked like when it was bought. Numbers only, so it is cheap to store and compare. */
export interface EntryFeatures {
  chain: string;
  dex: string;
  onCurve: boolean;
  trending: boolean;
  ageMin: number | null;
  liquidityUsd: number;
  marketCapUsd: number;
  turnover: number | null;
  change5m: number | null;
  change1h: number | null;
  buySharePct: number | null;
  trades: number | null;
  buyers: number | null;
  holders: number | null;
  top10Pct: number | null;
  devHoldingPct: number | null;
  devVerdict: string | null;
  riskScore: number | null;
  lpLockedPct: number | null;
  curvePct: number | null;
  points: number | null;
}

export interface JournalEntry {
  /** Random id for this trade. */
  id: string;
  key: string;
  symbol: string;
  lane: JournalLane;
  mode: 'paper' | 'sniper';
  openedAt: number;
  entryPrice: number;
  sizeUsd: number;
  features: EntryFeatures;
  /** Version of the filter rules the snipe was judged by. */
  rules: string;
  closedAt?: number;
  /** What sold the last of it: a take profit, the stop loss, the guard, the time limit or a manual sell. */
  exitRule?: string;
  pnlUsd?: number;
  pnlPct?: number;
  /** True once the data service has this version of the entry. */
  synced?: boolean;
}

export const RULES_VERSION = 'lanes-v1';
const KEY = 'arctos_snipe_journal_v1';
export const MAX_JOURNAL = 500;

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function randomId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Reads the details the sniper already has for a token at the moment it is bought. */
export function entryFeatures(t: SniperToken, security: Security | null | undefined, extra: { trending?: boolean; points?: number | null; now?: number } = {}): EntryFeatures {
  const now = extra.now ?? Date.now();
  const feed = 'score' in t ? (t as FeedToken) : null;
  const sec = security ?? feed?.security ?? null;
  const flow = feed ? (feed.flow1h.buys + feed.flow1h.sells > 0 ? feed.flow1h : feed.flow24h) : null;
  const trades = flow ? flow.buys + flow.sells : t.buys24h + t.sells24h;
  const buys = flow ? flow.buys : t.buys24h;
  return {
    chain: t.chain,
    dex: t.dex,
    onCurve: feed?.onCurve ?? false,
    trending: Boolean(extra.trending),
    ageMin: t.createdAt ? Math.round((now - t.createdAt) / 60_000) : null,
    liquidityUsd: t.liquidityUsd,
    marketCapUsd: t.marketCapUsd,
    turnover: t.liquidityUsd > 0 ? t.volume24hUsd / t.liquidityUsd : null,
    change5m: t.change5m,
    change1h: t.change1h,
    buySharePct: trades > 0 ? (buys / trades) * 100 : null,
    trades: trades || null,
    buyers: flow?.buyers || null,
    holders: feed?.holders ?? sec?.holders ?? null,
    top10Pct: top10Of(t, sec),
    devHoldingPct: feed?.developer?.holdingPct ?? null,
    devVerdict: feed?.developer?.verdict ?? null,
    riskScore: sec?.available ? sec.riskScore : null,
    lpLockedPct: sec?.lpLockedPct ?? null,
    curvePct: feed?.graduation?.percent ?? null,
    points: extra.points ?? null,
  };
}

export function newEntry(t: SniperToken, lane: JournalLane, mode: JournalEntry['mode'], sizeUsd: number, features: EntryFeatures, now = Date.now()): JournalEntry {
  return { id: randomId(), key: t.id, symbol: t.symbol.slice(0, 24), lane, mode, openedAt: now, entryPrice: t.priceUsd, sizeUsd, features, rules: RULES_VERSION };
}

const LANES: JournalLane[] = ['launch', 'curve', 'smart', 'filters', 'manual'];

/** Rebuilds the journal from untrusted stored JSON. */
export function sanitizeJournal(raw: unknown): JournalEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: JournalEntry[] = [];
  for (const x of raw.slice(-MAX_JOURNAL)) {
    if (!x || typeof x !== 'object') continue;
    const o = x as Record<string, unknown>;
    const openedAt = finite(o.openedAt), entryPrice = finite(o.entryPrice), sizeUsd = finite(o.sizeUsd);
    if (typeof o.id !== 'string' || !/^[0-9a-f]{8,64}$/.test(o.id) || typeof o.key !== 'string' || o.key.length > 120) continue;
    if (!LANES.includes(o.lane as JournalLane) || openedAt === null || entryPrice === null || entryPrice <= 0 || sizeUsd === null) continue;
    if (!o.features || typeof o.features !== 'object') continue;
    const f = o.features as Record<string, unknown>;
    const features: EntryFeatures = {
      chain: typeof f.chain === 'string' ? f.chain.slice(0, 24) : '',
      dex: typeof f.dex === 'string' ? f.dex.slice(0, 40) : '',
      onCurve: f.onCurve === true,
      trending: f.trending === true,
      ageMin: finite(f.ageMin), liquidityUsd: finite(f.liquidityUsd) ?? 0, marketCapUsd: finite(f.marketCapUsd) ?? 0,
      turnover: finite(f.turnover), change5m: finite(f.change5m), change1h: finite(f.change1h),
      buySharePct: finite(f.buySharePct), trades: finite(f.trades), buyers: finite(f.buyers), holders: finite(f.holders),
      top10Pct: finite(f.top10Pct), devHoldingPct: finite(f.devHoldingPct), devVerdict: typeof f.devVerdict === 'string' ? f.devVerdict.slice(0, 12) : null,
      riskScore: finite(f.riskScore), lpLockedPct: finite(f.lpLockedPct), curvePct: finite(f.curvePct), points: finite(f.points),
    };
    const entry: JournalEntry = {
      id: o.id, key: o.key, symbol: typeof o.symbol === 'string' ? o.symbol.slice(0, 24) : '?', lane: o.lane as JournalLane,
      mode: o.mode === 'sniper' ? 'sniper' : 'paper', openedAt, entryPrice, sizeUsd, features,
      rules: typeof o.rules === 'string' ? o.rules.slice(0, 24) : RULES_VERSION, synced: o.synced === true,
    };
    const closedAt = finite(o.closedAt);
    if (closedAt !== null) {
      entry.closedAt = closedAt;
      entry.exitRule = typeof o.exitRule === 'string' ? o.exitRule.slice(0, 40) : 'sold';
      entry.pnlUsd = finite(o.pnlUsd) ?? 0;
      entry.pnlPct = finite(o.pnlPct) ?? 0;
    }
    out.push(entry);
  }
  return out;
}

export function loadJournal(): JournalEntry[] {
  try {
    return sanitizeJournal(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
  } catch {
    return [];
  }
}

export function saveJournal(list: JournalEntry[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX_JOURNAL)));
  } catch {
    /* storage blocked */
  }
}

interface Fill { key: string; side: 'buy' | 'sell'; qty: number; time: number; realizedPnlUsd: number | null; note: string }

/**
 * Marks open entries as finished once their position is gone, from the paper account's fills:
 * profit is the realized result of every sale since the snipe opened.
 */
export function closeFinished(list: JournalEntry[], heldKeys: Set<string>, fills: Fill[], now = Date.now()): { list: JournalEntry[]; changed: boolean } {
  let changed = false;
  const next = list.map((e) => {
    if (e.closedAt !== undefined || e.mode !== 'paper' || heldKeys.has(e.key)) return e;
    const sales = fills.filter((f) => f.key === e.key && f.side === 'sell' && f.time >= e.openedAt);
    // A position can vanish before its sale is listed; wait for the sale.
    if (sales.length === 0) {
      if (now - e.openedAt < 7 * 86_400_000) return e;
      changed = true;
      return { ...e, closedAt: now, exitRule: 'unknown', pnlUsd: 0, pnlPct: 0, synced: false };
    }
    const pnlUsd = sales.reduce((s, f) => s + (f.realizedPnlUsd ?? 0), 0);
    const last = sales.reduce((a, b) => (b.time > a.time ? b : a));
    changed = true;
    return { ...e, closedAt: last.time, exitRule: last.note || 'sold', pnlUsd, pnlPct: e.sizeUsd > 0 ? (pnlUsd / e.sizeUsd) * 100 : 0, synced: false };
  });
  return { list: next, changed };
}

// ── Learning from finished trades ────────────────────────────────────────────

/** Below this many finished trades, suggestions are too unreliable to apply. */
export const MIN_TRADES_TO_SUGGEST = 30;

export interface LaneStats { lane: JournalLane; finished: number; wins: number; winRatePct: number | null; pnlUsd: number; avgPnlPct: number | null }

export function laneStats(list: JournalEntry[]): LaneStats[] {
  const out: LaneStats[] = [];
  for (const lane of LANES) {
    const done = list.filter((e) => e.lane === lane && e.closedAt !== undefined);
    const open = list.some((e) => e.lane === lane);
    if (!open) continue;
    const wins = done.filter((e) => (e.pnlUsd ?? 0) > 0).length;
    const pnlUsd = done.reduce((s, e) => s + (e.pnlUsd ?? 0), 0);
    out.push({
      lane, finished: done.length, wins,
      winRatePct: done.length ? (wins / done.length) * 100 : null,
      pnlUsd,
      avgPnlPct: done.length ? done.reduce((s, e) => s + (e.pnlPct ?? 0), 0) / done.length : null,
    });
  }
  return out;
}

/** Filter settings the journal may suggest changing. Each maps to one limit in the lanes. */
export interface AutoTuning {
  minBuySharePct: number;
  maxTop10Pct: number;
  minHolders: number;
  minCurvePct: number;
  maxCurvePct: number;
  minLiquidityUsd: number;
}

export interface Suggestion {
  id: string;
  feature: keyof EntryFeatures;
  setting: keyof AutoTuning;
  value: number;
  text: string;
  /** Win rate of trades on the suggested side, and how many there were. */
  winRatePct: number;
  trades: number;
  /** Win rate of the trades the change would have skipped. */
  otherWinRatePct: number;
  otherTrades: number;
}

const FEATURE_SETTINGS: Array<{ feature: keyof EntryFeatures; setting: keyof AutoTuning; keep: 'above' | 'below'; label: string; unit: string }> = [
  { feature: 'buySharePct', setting: 'minBuySharePct', keep: 'above', label: 'share of trades that are buys', unit: '%' },
  { feature: 'top10Pct', setting: 'maxTop10Pct', keep: 'below', label: 'share held by the top 10 wallets', unit: '%' },
  { feature: 'holders', setting: 'minHolders', keep: 'above', label: 'holder count', unit: '' },
  { feature: 'curvePct', setting: 'minCurvePct', keep: 'above', label: 'bonding curve progress', unit: '%' },
  { feature: 'curvePct', setting: 'maxCurvePct', keep: 'below', label: 'bonding curve progress', unit: '%' },
  { feature: 'liquidityUsd', setting: 'minLiquidityUsd', keep: 'above', label: 'liquidity', unit: '$' },
];

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Compares the auto lanes' finished trades on each side of the median of one detail. When the side
 * a tighter limit would keep wins clearly more often, with enough trades on both sides, it
 * suggests that limit. Nothing is suggested below MIN_TRADES_TO_SUGGEST finished trades.
 */
export function suggestTuning(list: JournalEntry[], current: AutoTuning): Suggestion[] {
  const done = list.filter((e) => e.closedAt !== undefined && (e.lane === 'launch' || e.lane === 'curve' || e.lane === 'smart'));
  if (done.length < MIN_TRADES_TO_SUGGEST) return [];
  const out: Suggestion[] = [];
  for (const fs of FEATURE_SETTINGS) {
    const withValue = done.filter((e) => e.features[fs.feature] != null) as JournalEntry[];
    if (withValue.length < MIN_TRADES_TO_SUGGEST) continue;
    const values = withValue.map((e) => e.features[fs.feature] as number);
    const cut = median(values);
    const kept = withValue.filter((e) => (fs.keep === 'above' ? (e.features[fs.feature] as number) >= cut : (e.features[fs.feature] as number) <= cut));
    const dropped = withValue.filter((e) => !kept.includes(e));
    if (kept.length < 10 || dropped.length < 10) continue;
    const rate = (xs: JournalEntry[]) => (xs.filter((e) => (e.pnlUsd ?? 0) > 0).length / xs.length) * 100;
    const keptRate = rate(kept);
    const droppedRate = rate(dropped);
    if (keptRate - droppedRate < 15) continue;
    const value = fs.unit === '$' ? Math.round(cut / 1000) * 1000 : Math.round(cut);
    const tighter = fs.keep === 'above' ? value > current[fs.setting] : value < current[fs.setting];
    if (!tighter) continue;
    const shown = fs.unit === '$' ? `$${value.toLocaleString()}` : `${value}${fs.unit}`;
    out.push({
      id: `${fs.setting}:${value}`, feature: fs.feature, setting: fs.setting, value,
      text: `Only buy when the ${fs.label} is ${fs.keep === 'above' ? 'at least' : 'at most'} ${shown}. Those trades won ${keptRate.toFixed(0)}% of the time (${kept.length} trades), the rest ${droppedRate.toFixed(0)}% (${dropped.length} trades).`,
      winRatePct: keptRate, trades: kept.length, otherWinRatePct: droppedRate, otherTrades: dropped.length,
    });
  }
  return out;
}

export const DEFAULT_TUNING: AutoTuning = {
  minBuySharePct: 55, maxTop10Pct: 30, minHolders: 40, minCurvePct: 15, maxCurvePct: 85, minLiquidityUsd: 10_000,
};
const TUNING_KEY = 'arctos_auto_tuning_v1';
const TUNING_RANGE: Record<keyof AutoTuning, [number, number]> = {
  minBuySharePct: [50, 90], maxTop10Pct: [5, 60], minHolders: [10, 5000], minCurvePct: [0, 95], maxCurvePct: [5, 100], minLiquidityUsd: [1_000, 5_000_000],
};

/** The limits you approved, checked against sane ranges. Anything else is dropped. */
export function sanitizeTuning(raw: unknown): Partial<AutoTuning> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: Partial<AutoTuning> = {};
  for (const k of Object.keys(TUNING_RANGE) as Array<keyof AutoTuning>) {
    const v = finite(r[k]);
    const [lo, hi] = TUNING_RANGE[k];
    if (v !== null && v >= lo && v <= hi) out[k] = v;
  }
  return out;
}

export function loadTuning(): Partial<AutoTuning> {
  try {
    return sanitizeTuning(JSON.parse(localStorage.getItem(TUNING_KEY) ?? 'null'));
  } catch {
    return {};
  }
}

export function saveTuning(t: Partial<AutoTuning>): void {
  try {
    localStorage.setItem(TUNING_KEY, JSON.stringify(sanitizeTuning(t)));
  } catch {
    /* storage blocked */
  }
}
