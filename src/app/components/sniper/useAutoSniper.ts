// The auto sniper loop. While it is on and the page is open, it scans the launchpad feeds, the
// newest and busiest pools and DexScreener's lists of every chain it covers (Solana and BNB Chain
// by default) every 20 seconds, judges every token with either the automatic filter or the user's
// own filters, and buys the best one that passes, within the budget and open position limit.
//
// The automatic filter has three lanes, each with its own safety checks and exit plan:
//   * new launches, 5 to 60 minutes old with an ordinary pool,
//   * pre bond tokens, still on a launchpad's bonding curve (one curve launchpad per chain is
//     read on each scan, in turn, so every launchpad is covered within a few minutes),
//   * trending and older tokens, off unless switched on.
// Every scan is logged, with why tokens were skipped.

import { useCallback, useEffect, useRef, useState } from 'react';
import { curveVerdict, isLaunchAge, launchVerdict, type Tuning } from '../../lib/launchSnipe';
import { smartVerdict, type SmartVerdict } from '../../lib/smartSnipe';
import type { AutoLanes } from '../../lib/walletSnipes';
import {
  discoverService, judge, passesFilters, sniperService,
  type ChainOption, type FeedToken, type Security, type SniperFilters, type SniperToken,
} from '../../services/sniperService';

export type AutoStrategy = 'smart' | 'filters';
/** The lane that picked a token: the automatic filter's three, or the user's own filters. */
export type AutoLane = 'launch' | 'curve' | 'smart' | 'filters';

export const LANE_LABEL: Record<AutoLane, string> = {
  launch: 'new launch', curve: 'pre bond', smart: 'trending', filters: 'your filters',
};

export interface AutoEvent {
  id: number;
  at: number;
  tone: 'buy' | 'sell' | 'skip' | 'info' | 'error';
  text: string;
}

export interface ScanSummary {
  at: number;
  scanned: number;
  passed: number;
  /** Why tokens were skipped, most common first. */
  skipped: Array<[string, number]>;
  best: { symbol: string; points: number } | null;
  /** Tokens looked at per lane in this scan. */
  lanes?: Partial<Record<AutoLane, number>>;
  /** Contract checks run in this scan. */
  checks?: number;
}

interface Options {
  enabled: boolean;
  strategy: AutoStrategy;
  /** The chains to scan now. Read at each scan, so a chain whose wallet runs dry drops out. */
  chains: () => ChainOption[];
  /** Names the chains covered, for the log, and restarts the loop when they change. */
  scope: string;
  filters: SniperFilters;
  /** Lanes the automatic filter buys from. */
  lanes: AutoLanes;
  /** Limits approved from the snipe journal. */
  tuning: Tuning;
  /** Already bought or held, so never bought again. */
  isDone: (id: string) => boolean;
  /** A reason buying is not possible right now (budget, positions, locked wallet), or null. */
  blocked: () => string | null;
  /** Buys the token. Resolves true when it was bought. */
  buy: (token: SniperToken, why: string, lane: AutoLane, info: { security: Security | null; trending: boolean; points: number }) => Promise<boolean>;
}

const SCAN_MS = 20_000;
const SECURITY_TTL = 10 * 60_000;
/** A failed check is tried again sooner, since a new token is often not indexed at first. */
const FAILED_CHECK_TTL = 60_000;
/** Contract checks per lane per scan, best candidates first. Checks are cached, so coverage grows. */
const CHECKS_PER_LANE = 4;
/** Contract checks per scan for your own filters. */
const CHECKS_PER_SCAN = 4;

/** Groups skip reasons, so the log can say "12 already pumped" rather than list them all. */
function category(reason: string): string {
  if (/spike|Late buyers|move has likely happened|most of the run/.test(reason)) return 'already pumped';
  if (/bots/.test(reason)) return 'bot style buying';
  if (/Mint authority|Freeze authority/.test(reason)) return 'live mint or freeze authority';
  if (/Top 10|Holder spread|Holder count|holders$|different buyers/.test(reason)) return 'holders too concentrated or too few';
  if (/Liquidity lock|burned or locked/.test(reason)) return 'liquidity not locked';
  if (/days old|Too little trading/.test(reason)) return 'old or quiet token';
  if (/too new to judge|not a new launch|Launch time unknown/.test(reason)) return 'outside the launch window';
  if (/Falling/.test(reason)) return 'falling right now';
  if (/Liquidity|thin/.test(reason)) return 'thin liquidity';
  if (/bonding curve/.test(reason)) return 'early on its bonding curve';
  if (/Sellers|buys/.test(reason)) return 'sellers in control';
  if (/not checked|checked/.test(reason)) return 'contract not checked';
  if (/Too few trades/.test(reason)) return 'too few trades';
  if (/minutes old/.test(reason)) return 'pool too new';
  if (/Market cap/.test(reason)) return 'market cap too small or thin';
  if (/risk|honeypot|tax|Developer|blocked/i.test(reason)) return 'risky contract or developer';
  if (/strong enough|Score/.test(reason)) return 'not strong enough';
  return 'other';
}

export function useAutoSniper(o: Options) {
  const [events, setEvents] = useState<AutoEvent[]>([]);
  const [summary, setSummary] = useState<ScanSummary | null>(null);
  const [scanning, setScanning] = useState(false);
  const security = useRef(new Map<string, { at: number; value: Security | null }>());
  const busy = useRef(false);
  const lastBlock = useRef<string | null>(null);
  const seq = useRef(0);
  const opts = useRef(o);
  useEffect(() => {
    opts.current = o;
  });

  const log = useCallback((tone: AutoEvent['tone'], text: string) => {
    seq.current += 1;
    const id = seq.current;
    setEvents((list) => [{ id, at: Date.now(), tone, text }, ...list].slice(0, 30));
  }, []);

  const securityOf = useCallback(async (t: SniperToken): Promise<Security | null> => {
    const hit = security.current.get(t.id);
    if (hit && Date.now() - hit.at < SECURITY_TTL) return hit.value;
    const value = await sniperService.security(t.chain, t.address).catch(() => null);
    // A miss is kept for a minute only, so the next scans try again.
    security.current.set(t.id, { at: value?.available ? Date.now() : Date.now() - SECURITY_TTL + FAILED_CHECK_TTL, value });
    return value;
  }, []);

  // Which curve launchpad each chain reads next.
  const curveTurn = useRef(new Map<string, number>());
  const curvePad = useCallback(async (chain: ChainOption): Promise<FeedToken[]> => {
    const pads = chain.launchpads.filter((l) => l.curve);
    if (pads.length === 0) return [];
    const i = curveTurn.current.get(chain.key) ?? 0;
    curveTurn.current.set(chain.key, (i + 1) % pads.length);
    return sniperService.feed(chain.key, pads[i % pads.length].id, 'active').then((r) => r.tokens.filter((t) => t.onCurve)).catch(() => []);
  }, []);

  const scan = useCallback(async () => {
    const { chains, strategy, filters, lanes, tuning, isDone, blocked, buy } = opts.current;
    if (busy.current) return;
    const block = blocked();
    if (block) {
      if (lastBlock.current !== block) log('info', `Paused: ${block}`);
      lastBlock.current = block;
      return;
    }
    lastBlock.current = null;
    const scope = chains();
    if (scope.length === 0) return;
    const byKey = new Map(scope.map((c) => [c.key as string, c]));
    busy.current = true;
    setScanning(true);
    try {
      // Every source on every chain at once. Each is cached by the data service, so this is cheap.
      const perChain = await Promise.all(scope.map((chain) => Promise.all([
        sniperService.feed(chain.key, 'all', 'active').then((r) => r.tokens).catch(() => [] as FeedToken[]),
        sniperService.feed(chain.key, 'all', 'new').then((r) => r.tokens).catch(() => [] as FeedToken[]),
        discoverService.list('boosted', chain.key).then((r) => r.tokens).catch(() => []),
        discoverService.list('profiles', chain.key).then((r) => r.tokens).catch(() => []),
        discoverService.list('takeovers', chain.key).then((r) => r.tokens).catch(() => []),
        // One curve launchpad per chain per scan, in turn, for the pre bond lane.
        strategy === 'smart' && lanes.curve ? curvePad(chain) : Promise.resolve([] as FeedToken[]),
      ])));
      const metas = await discoverService.metas().then((r) => r.metas).catch(() => []);
      const active = perChain.flatMap((c) => c[0]);
      const fresh = perChain.flatMap((c) => c[1]);
      const boosted = perChain.flatMap((c) => c[2]);
      const profiles = perChain.flatMap((c) => c[3]);
      const takeovers = perChain.flatMap((c) => c[4]);
      const curves = perChain.flatMap((c) => c[5]);
      // The two narratives gaining most in the last hour add their tokens.
      const rising = metas.filter((m) => (m.change1h ?? 0) > 0).sort((a, b) => (b.change1h ?? 0) - (a.change1h ?? 0)).slice(0, 2);
      const metaTokens = (await Promise.all(rising.map((m) => discoverService.meta(m.slug).then((r) => r.tokens).catch(() => [])))).flat();

      const pool = new Map<string, { token: SniperToken; trending: boolean }>();
      for (const t of [...active, ...fresh, ...curves]) pool.set(t.id, { token: t, trending: false });
      for (const t of [...boosted, ...profiles, ...takeovers, ...metaTokens]) {
        if (!byKey.has(t.chain)) continue;
        const seen = pool.get(t.id);
        pool.set(t.id, { token: seen?.token ?? t, trending: true });
      }
      const candidates = [...pool.values()].filter(({ token }) => !isDone(token.id));
      const skipped = new Map<string, number>();
      const skip = (reason: string) => skipped.set(category(reason), (skipped.get(category(reason)) ?? 0) + 1);
      let winners: Array<{ token: SniperToken; points: number; why: string; lane: AutoLane; security?: Security | null; trending?: boolean }> = [];
      const laneCounts: Partial<Record<AutoLane, number>> = {};
      let checks = 0;

      if (strategy === 'smart') {
        // Each token goes to one lane: on a bonding curve, a new launch, or older.
        const now = Date.now();
        const laneOf = (t: SniperToken): AutoLane | null => {
          if ('onCurve' in t && (t as FeedToken).onCurve) return lanes.curve ? 'curve' : null;
          if (isLaunchAge(t, now)) return lanes.launch ? 'launch' : null;
          return lanes.trending ? 'smart' : null;
        };
        const verdict = (lane: AutoLane, t: SniperToken, sec: Security | null, trending: boolean): SmartVerdict =>
          lane === 'launch' ? launchVerdict(t, sec, { now, trending, tuning })
            : lane === 'curve' ? curveVerdict(t, sec, { now, trending, tuning })
              : smartVerdict(t, sec, { now, trending });
        // Judge with the contract check assumed clean first, then check the best few for real.
        const assumed: Security = {
          available: true, riskScore: 0, riskLevel: 'low', flags: [], buyTaxPct: 0, sellTaxPct: 0, holders: 1_000_000, isHoneypot: false,
          mintActive: false, freezeActive: false, top10Pct: null, lpLockedPct: 100, source: 'assumed',
        };
        const known = (t: SniperToken): Security | null => ('security' in t && (t as FeedToken).security) || security.current.get(t.id)?.value || null;
        const byLane = new Map<AutoLane, Array<{ token: SniperToken; trending: boolean; points: number }>>();
        for (const c of candidates) {
          const lane = laneOf(c.token);
          if (!lane) continue;
          laneCounts[lane] = (laneCounts[lane] ?? 0) + 1;
          const sec = known(c.token);
          // Before the real check, unknown holders are assumed fine so the best get checked for real.
          const guess = sec?.available ? sec : { ...assumed, top10Pct: (c.token as FeedToken).top10Pct ?? 0 };
          const v = verdict(lane, c.token, guess, c.trending);
          if (!v.ok) {
            skip(v.reasons[0]);
            continue;
          }
          const list = byLane.get(lane) ?? [];
          list.push({ token: c.token, trending: c.trending, points: v.points });
          byLane.set(lane, list);
        }
        for (const [lane, list] of byLane) {
          for (const c of list.sort((a, b) => b.points - a.points).slice(0, CHECKS_PER_LANE)) {
            const cached = known(c.token);
            if (!cached?.available) checks += 1;
            const sec = cached?.available ? cached : await securityOf(c.token);
            const v = verdict(lane, c.token, sec, c.trending);
            if (v.ok) winners.push({ token: c.token, points: v.points, lane, security: sec, trending: c.trending, why: `${LANE_LABEL[lane]}: ${v.good.slice(0, 2).join(', ') || `${v.points} points`}` });
            else skip(v.reasons[0]);
          }
        }
      } else {
        for (const { token } of candidates) {
          if ('score' in token) {
            const v = judge(token as FeedToken, filters, byKey.get(token.chain)?.riskChecks ?? true);
            if (v.ok) winners.push({ token, points: (token as FeedToken).score.total, lane: 'filters', why: `score ${(token as FeedToken).score.total}` });
            else skip(v.reasons[0]);
          } else if (winners.length < CHECKS_PER_SCAN) {
            const v = passesFilters(token, (await securityOf(token)) ?? undefined, filters);
            if (v.ok) winners.push({ token, points: 50, lane: 'filters', why: 'passes your filters' });
            else skip(v.reasons[0]);
          }
        }
      }

      winners = winners.sort((a, b) => b.points - a.points);
      const best = winners[0];
      setSummary({
        at: Date.now(),
        scanned: candidates.length,
        passed: winners.length,
        skipped: [...skipped.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5),
        best: best ? { symbol: best.token.symbol, points: best.points } : null,
        lanes: laneCounts,
        checks,
      });
      if (!best) return;
      const ok = await buy(best.token, best.why, best.lane, { security: best.security ?? security.current.get(best.token.id)?.value ?? null, trending: Boolean(best.trending), points: best.points });
      if (ok) log('buy', `Bought ${best.token.symbol} on ${byKey.get(best.token.chain)?.name ?? best.token.chain}: ${best.why}`);
    } catch (e) {
      log('error', e instanceof Error ? e.message : 'The scan failed.');
    } finally {
      busy.current = false;
      setScanning(false);
    }
  }, [log, securityOf, curvePad]);

  useEffect(() => {
    if (!o.enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    let live = true;
    const loop = async () => {
      if (!live) return;
      if (!document.hidden) await scan();
      if (live) timer = setTimeout(loop, SCAN_MS);
    };
    const laneNames = [o.lanes.launch && 'new launches', o.lanes.curve && 'pre bond tokens', o.lanes.trending && 'trending tokens'].filter(Boolean).join(', ');
    log('info', `Auto sniping started with ${o.strategy === 'smart' ? `the automatic filter (${laneNames})` : 'your filters'} on ${o.scope}.`);
    void loop();
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.enabled, o.strategy, o.scope, o.lanes.launch, o.lanes.curve, o.lanes.trending]);

  return { events, summary, scanning, log };
}
