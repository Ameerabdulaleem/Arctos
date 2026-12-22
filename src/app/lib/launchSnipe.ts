// The new launch lane of the automatic filter. It looks at tokens between 5 and 60 minutes old,
// before most traders find them, and only buys when every safety check passes: a real contract
// check, no live mint or freeze authority, no sell tax, liquidity that cannot be pulled, holders
// spread out, a developer who holds little and has no poor record, and real buyers rather than
// bots. Early entries carry the most rug risk of any trade, so the lane buys smaller and its exit
// plan is quicker. Missing data is treated as a failed check, never as a pass.

import type { FeedToken, Security, SniperToken } from '../services/sniperService';
import type { SmartVerdict } from './smartSnipe';
import type { AutoTuning } from './snipeJournal';

/** Limits you approved from the snipe journal. Each replaces the lane's default for that limit. */
export type Tuning = Partial<AutoTuning>;

/** Youngest and oldest a token may be for the launch lane, in minutes. */
export const LAUNCH_MIN_AGE_MIN = 5;
export const LAUNCH_MAX_AGE_MIN = 60;
/** The lowest points a new launch needs to be bought. */
export const LAUNCH_MIN_POINTS = 45;
/** Share of the normal snipe size the launch lane spends, since early entries are riskier. */
export const LAUNCH_SIZE_SHARE = 0.5;

/** Safety limits for the lane. */
export const LAUNCH_LIMITS = {
  maxTop10Pct: 30,
  minLpLockedPct: 90,
  maxDevHoldingPct: 5,
  maxRiskScore: 20,
  maxTaxPct: 1,
  minHolders: 50,
  minTrades: 40,
  minBuySharePct: 55,
  /** Above this share of buys the flow looks like bots buying from themselves. */
  maxBuySharePct: 90,
  minLiquidityUsd: 10_000,
  minMarketCapUsd: 8_000,
  minCurvePct: 10,
} as const;

const pct = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(0)}%`;

function isFeed(t: SniperToken): t is FeedToken {
  return 'score' in t && typeof (t as FeedToken).score === 'object';
}

/**
 * Share of a pool's liquidity tokens that are burned or locked, in percent. Pump.fun burns the
 * liquidity tokens of every coin it moves to its own PumpSwap pool, so those pools count as fully
 * burned even when the contract check reports nothing. A PumpSwap pool for any other token is
 * judged on the check alone, since anyone can open one with liquidity they can take back.
 */
export function lpLockedOf(t: Pick<SniperToken, 'chain' | 'dex' | 'address'>, sec: Security | null | undefined): number | null {
  if (t.chain === 'solana' && t.dex === 'pumpswap' && t.address.endsWith('pump')) return 100;
  return sec?.lpLockedPct ?? null;
}

/**
 * Share held by the ten biggest wallets. On a bonding curve the biggest holder is the curve itself,
 * holding the tokens not sold yet, so it is left out there and the next ones are counted instead.
 */
export function top10Of(t: SniperToken, sec: Security | null | undefined): number | null {
  const feed = isFeed(t) ? t : null;
  const shares = sec?.topHolderPcts;
  if (feed?.onCurve && shares && shares.length > 1) {
    return Math.round(shares.slice(1, 11).reduce((a, b) => a + b, 0) * 10) / 10;
  }
  return feed?.top10Pct ?? sec?.top10Pct ?? null;
}

/** Age in minutes, or null when the pool's creation time is unknown. */
export function ageMinutes(t: Pick<SniperToken, 'createdAt'>, now = Date.now()): number | null {
  return t.createdAt ? (now - t.createdAt) / 60_000 : null;
}

/** True when the token is young enough for the launch lane. */
export function isLaunchAge(t: Pick<SniperToken, 'createdAt'>, now = Date.now()): boolean {
  const age = ageMinutes(t, now);
  return age != null && age <= LAUNCH_MAX_AGE_MIN;
}

function flowOf(t: SniperToken): { buys: number; sells: number; buyers: number | null } {
  if (isFeed(t)) {
    // The last hour when it has enough trades to judge, otherwise the day.
    const f = t.flow1h.buys + t.flow1h.sells >= 30 ? t.flow1h : t.flow24h;
    return { buys: f.buys, sells: f.sells, buyers: f.buyers || null };
  }
  return { buys: t.buys24h, sells: t.sells24h, buyers: null };
}

/** The launch lane's verdict on one token. `security` is the contract check, when known. */
export function launchVerdict(t: SniperToken, security: Security | null | undefined, opts: { now?: number; trending?: boolean; tuning?: Tuning } = {}): SmartVerdict {
  const now = opts.now ?? Date.now();
  const tu = opts.tuning ?? {};
  const L = {
    ...LAUNCH_LIMITS,
    ...(tu.minBuySharePct != null && { minBuySharePct: tu.minBuySharePct }),
    ...(tu.maxTop10Pct != null && { maxTop10Pct: tu.maxTop10Pct }),
    ...(tu.minHolders != null && { minHolders: tu.minHolders }),
    ...(tu.minLiquidityUsd != null && { minLiquidityUsd: tu.minLiquidityUsd }),
  };
  const reasons: string[] = [];
  const good: string[] = [];
  const feed = isFeed(t) ? t : null;
  const onCurve = feed?.onCurve ?? false;
  const sec = security ?? feed?.security ?? null;

  if (!(t.priceUsd > 0)) reasons.push('No live price');
  const age = ageMinutes(t, now);
  if (age == null) reasons.push('Launch time unknown');
  else if (age < LAUNCH_MIN_AGE_MIN) reasons.push(`Only ${age.toFixed(0)} minutes old, too new to judge`);
  else if (age > LAUNCH_MAX_AGE_MIN) reasons.push(`Over ${LAUNCH_MAX_AGE_MIN} minutes old, not a new launch`);
  if (feed?.score.blocked) reasons.push(feed.score.warnings[0] ?? 'A serious risk was found');

  // The contract check is required. Every unknown below counts as a fail.
  if (!sec?.available) {
    reasons.push('Contract not checked yet');
  } else {
    if (sec.isHoneypot) reasons.push('Flagged as a honeypot');
    if (sec.riskScore > L.maxRiskScore) reasons.push(`Contract risk score ${sec.riskScore} is too high`);
    if (sec.mintActive !== false) reasons.push(sec.mintActive ? 'Mint authority is still live' : 'Mint authority not confirmed off');
    if (t.chain === 'solana' && sec.freezeActive !== false) reasons.push(sec.freezeActive ? 'Freeze authority is still live' : 'Freeze authority not confirmed off');
    if (Math.max(sec.buyTaxPct ?? 0, sec.sellTaxPct ?? 0) > L.maxTaxPct) reasons.push('Trade tax above 1%');
  }

  const top10 = top10Of(t, sec);
  if (top10 == null) reasons.push('Holder spread not known yet');
  else if (top10 > L.maxTop10Pct) reasons.push(`Top 10 wallets hold ${top10.toFixed(0)}%`);
  else good.push(`Top 10 wallets hold only ${top10.toFixed(0)}%`);

  if (onCurve) {
    // On a bonding curve nobody can pull the liquidity, so there is no pool to lock.
    const progress = feed?.graduation?.percent ?? 0;
    if (progress < L.minCurvePct) reasons.push(`Only ${progress.toFixed(0)}% along its bonding curve`);
    if (t.marketCapUsd < L.minMarketCapUsd) reasons.push('Market cap under $8k');
  } else {
    const lp = lpLockedOf(t, sec);
    if (lp == null) reasons.push('Liquidity lock not confirmed');
    else if (lp < L.minLpLockedPct) reasons.push(`Only ${lp.toFixed(0)}% of liquidity is burned or locked`);
    else good.push('Liquidity burned or locked');
    if (t.liquidityUsd < L.minLiquidityUsd) reasons.push(`Liquidity under $${Math.round(L.minLiquidityUsd / 1000)}k`);
  }

  const dev = feed?.developer ?? null;
  if (dev?.holdingPct != null && dev.holdingPct > L.maxDevHoldingPct) reasons.push(`Developer still holds ${dev.holdingPct.toFixed(0)}%`);
  if (dev?.verdict === 'poor') reasons.push('Developer has a poor record');
  if (dev?.verdict === 'proven') good.push('Developer has launched winners before');

  const holders = feed?.holders ?? sec?.holders ?? null;
  if (holders != null && holders < L.minHolders) reasons.push(`Only ${holders} holders`);

  const flow = flowOf(t);
  const trades = flow.buys + flow.sells;
  const share = trades ? (flow.buys / trades) * 100 : null;
  if (trades < L.minTrades) reasons.push('Too few trades to trust');
  if (share == null || share < L.minBuySharePct) reasons.push(`Sellers in control (${share == null ? 'no' : share.toFixed(0) + '%'} buys)`);
  else if (share > L.maxBuySharePct) reasons.push(`${share.toFixed(0)}% of trades are buys, which looks like bots`);

  const m5 = t.change5m ?? 0;
  if (m5 >= 50) reasons.push(`Already ${pct(m5)} in 5 minutes, buying the top of a spike`);
  if (m5 <= -15) reasons.push(`Falling right now (${pct(m5)} in 5 minutes)`);

  // Points for what is left.
  let points = 0;
  if (share != null) points += Math.min(25, Math.max(0, ((share - L.minBuySharePct) / 20) * 25));
  if (holders != null) points += Math.min(15, (Math.log10(Math.max(1, holders) / L.minHolders) / Math.log10(20)) * 15);
  if (flow.buyers != null && flow.buyers >= 30) points += 5;
  if (top10 != null) points += Math.max(0, Math.min(15, ((L.maxTop10Pct - top10) / 20) * 15));
  if (m5 >= 0 && m5 <= 25) points += 10;
  if (onCurve) points += Math.min(10, ((feed?.graduation?.percent ?? 0) / 100) * 10);
  else if (t.liquidityUsd > 0) points += Math.min(10, (Math.log10(t.liquidityUsd / L.minLiquidityUsd) / Math.log10(10)) * 10);
  if (sec?.available && sec.riskScore <= 5) points += 10;
  if (dev && dev.holdingPct != null && dev.holdingPct <= 2) points += 5;
  if (dev?.verdict === 'proven') points += 5;
  if (opts.trending) {
    points += 5;
    good.push('Getting attention on DexScreener');
  }
  points = Math.round(Math.max(0, Math.min(100, points)));
  if (reasons.length === 0 && points < LAUNCH_MIN_POINTS) reasons.push(`Not strong enough yet (${points} of ${LAUNCH_MIN_POINTS} points)`);
  if (share != null && share >= 60) good.unshift(`${share.toFixed(0)}% of trades are buys`);
  return { ok: reasons.length === 0, points, reasons, good };
}

// ── Pre bond lane ────────────────────────────────────────────────────────────
// Tokens still trading on a launchpad's bonding curve (Pump.fun, LetsBonk, Four.meme and the
// rest), caught before they graduate to a real pool. Most curve tokens never graduate, so this lane
// wants steady progress (not stuck near 0%, not about to finish), many real buyers, holders spread
// out, a developer who holds little and a clean contract. It buys small and exits quickly.

export const CURVE_MIN_POINTS = 45;
export const CURVE_LIMITS = {
  minCurvePct: 15,
  /** Past this, most of the run to graduation has already happened. */
  maxCurvePct: 85,
  minMarketCapUsd: 5_000,
  minAgeMin: 5,
  maxTop10Pct: 30,
  maxDevHoldingPct: 5,
  maxRiskScore: 20,
  minHolders: 40,
  minBuyers: 25,
  minTrades: 40,
  minBuySharePct: 55,
  maxBuySharePct: 90,
} as const;

/** The pre bond lane's verdict on a token still on its bonding curve. */
export function curveVerdict(t: SniperToken, security: Security | null | undefined, opts: { now?: number; trending?: boolean; tuning?: Tuning } = {}): SmartVerdict {
  const now = opts.now ?? Date.now();
  const tu = opts.tuning ?? {};
  const C = {
    ...CURVE_LIMITS,
    ...(tu.minBuySharePct != null && { minBuySharePct: tu.minBuySharePct }),
    ...(tu.maxTop10Pct != null && { maxTop10Pct: tu.maxTop10Pct }),
    ...(tu.minHolders != null && { minHolders: tu.minHolders }),
    ...(tu.minCurvePct != null && { minCurvePct: tu.minCurvePct }),
    ...(tu.maxCurvePct != null && { maxCurvePct: tu.maxCurvePct }),
  };
  const reasons: string[] = [];
  const good: string[] = [];
  const feed = isFeed(t) ? t : null;
  const sec = security ?? feed?.security ?? null;

  if (!feed?.onCurve) reasons.push('Not on a bonding curve');
  if (!(t.priceUsd > 0)) reasons.push('No live price');
  if (feed?.score.blocked) reasons.push(feed.score.warnings[0] ?? 'A serious risk was found');
  const age = ageMinutes(t, now);
  if (age != null && age < C.minAgeMin) reasons.push(`Only ${age.toFixed(0)} minutes old, too new to judge`);

  const progress = feed?.graduation?.percent ?? null;
  if (progress == null) reasons.push('Bonding curve progress unknown');
  else if (progress < C.minCurvePct) reasons.push(`Only ${progress.toFixed(0)}% along its bonding curve`);
  else if (progress > C.maxCurvePct) reasons.push(`Already ${progress.toFixed(0)}% along its curve, most of the run has happened`);
  else good.push(`${progress.toFixed(0)}% along its bonding curve`);
  if (t.marketCapUsd < C.minMarketCapUsd) reasons.push('Market cap under $5k');

  if (!sec?.available) {
    reasons.push('Contract not checked yet');
  } else {
    if (sec.isHoneypot) reasons.push('Flagged as a honeypot');
    if (sec.riskScore > C.maxRiskScore) reasons.push(`Contract risk score ${sec.riskScore} is too high`);
    if (sec.mintActive === true) reasons.push('Mint authority is still live');
    if (t.chain === 'solana' && sec.freezeActive === true) reasons.push('Freeze authority is still live');
    if (Math.max(sec.buyTaxPct ?? 0, sec.sellTaxPct ?? 0) > LAUNCH_LIMITS.maxTaxPct) reasons.push('Trade tax above 1%');
  }

  const top10 = top10Of(t, sec);
  if (top10 == null) reasons.push('Holder spread not known yet');
  else if (top10 > C.maxTop10Pct) reasons.push(`Top 10 wallets hold ${top10.toFixed(0)}%`);

  const dev = feed?.developer ?? null;
  if (dev?.holdingPct != null && dev.holdingPct > C.maxDevHoldingPct) reasons.push(`Developer still holds ${dev.holdingPct.toFixed(0)}%`);
  if (dev?.verdict === 'poor') reasons.push('Developer has a poor record');
  if (dev?.verdict === 'proven') good.push('Developer has launched winners before');

  const holders = feed?.holders ?? sec?.holders ?? null;
  if (holders == null || holders < C.minHolders) reasons.push(holders == null ? 'Holder count unknown' : `Only ${holders} holders`);

  const flow = flowOf(t);
  const trades = flow.buys + flow.sells;
  const share = trades ? (flow.buys / trades) * 100 : null;
  if (trades < C.minTrades) reasons.push('Too few trades to trust');
  if (flow.buyers != null && flow.buyers < C.minBuyers) reasons.push(`Only ${flow.buyers} different buyers`);
  if (share == null || share < C.minBuySharePct) reasons.push(`Sellers in control (${share == null ? 'no' : share.toFixed(0) + '%'} buys)`);
  else if (share > C.maxBuySharePct) reasons.push(`${share.toFixed(0)}% of trades are buys, which looks like bots`);

  const m5 = t.change5m ?? 0;
  if (m5 >= 40) reasons.push(`Already ${pct(m5)} in 5 minutes, buying the top of a spike`);
  if (m5 <= -15) reasons.push(`Falling right now (${pct(m5)} in 5 minutes)`);

  let points = 0;
  if (share != null) points += Math.min(25, Math.max(0, ((share - C.minBuySharePct) / 20) * 25));
  if (progress != null) points += Math.max(0, 15 - Math.abs(progress - 45) * 0.4);
  if (flow.buyers != null) points += Math.min(15, (flow.buyers / 150) * 15);
  if (holders != null) points += Math.min(10, (Math.log10(Math.max(1, holders) / C.minHolders) / Math.log10(20)) * 10);
  if (top10 != null) points += Math.max(0, Math.min(15, ((C.maxTop10Pct - top10) / 20) * 15));
  if (m5 >= 0 && m5 <= 20) points += 10;
  if (dev && dev.holdingPct != null && dev.holdingPct <= 2) points += 5;
  if (dev?.verdict === 'proven') points += 5;
  if (opts.trending) {
    points += 5;
    good.push('Getting attention on DexScreener');
  }
  points = Math.round(Math.max(0, Math.min(100, points)));
  if (reasons.length === 0 && points < CURVE_MIN_POINTS) reasons.push(`Not strong enough yet (${points} of ${CURVE_MIN_POINTS} points)`);
  if (share != null && share >= 60) good.unshift(`${share.toFixed(0)}% of trades are buys`);
  return { ok: reasons.length === 0, points, reasons, good };
}
