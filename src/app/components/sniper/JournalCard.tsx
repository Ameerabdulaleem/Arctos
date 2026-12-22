import { Brain, CheckCircle } from '@phosphor-icons/react';
import { useMemo } from 'react';
import { formatDollars } from '../../lib/format';
import {
  DEFAULT_TUNING, laneStats, MIN_TRADES_TO_SUGGEST, suggestTuning,
  type AutoTuning, type JournalEntry, type JournalLane,
} from '../../lib/snipeJournal';
import { Card, IconTile } from '../ui/common';

const LANE_NAME: Record<JournalLane, string> = {
  launch: 'New launches', curve: 'Pre bond', smart: 'Trending', filters: 'Your filters', manual: 'Your own picks',
};

const SETTING_NAME: Record<keyof AutoTuning, string> = {
  minBuySharePct: 'Lowest share of buys',
  maxTop10Pct: 'Most held by the top 10 wallets',
  minHolders: 'Fewest holders',
  minCurvePct: 'Lowest bonding curve progress',
  maxCurvePct: 'Highest bonding curve progress',
  minLiquidityUsd: 'Lowest liquidity',
};

const shown = (k: keyof AutoTuning, v: number) => (k === 'minLiquidityUsd' ? formatDollars(v, 0) : k === 'minHolders' ? String(v) : `${v}%`);

/** What the journal has learned from finished snipes, and the filter changes it suggests. */
export function JournalCard({ entries, tuning, onTuning, server }: {
  entries: JournalEntry[];
  tuning: Partial<AutoTuning>;
  onTuning: (t: Partial<AutoTuning>) => void;
  server: { stored: boolean; note: string | null };
}) {
  const stats = useMemo(() => laneStats(entries), [entries]);
  const suggestions = useMemo(() => suggestTuning(entries, { ...DEFAULT_TUNING, ...tuning }), [entries, tuning]);
  const finished = stats.reduce((s, l) => s + l.finished, 0);
  const wins = stats.reduce((s, l) => s + l.wins, 0);
  const open = entries.filter((e) => e.closedAt === undefined).length;
  const approved = Object.entries(tuning) as Array<[keyof AutoTuning, number]>;

  return (
    <Card className="space-y-4 p-5">
      <h2 className="flex items-center gap-2.5 font-semibold text-white"><IconTile tone="violet" size="sm"><Brain /></IconTile>Learning from your snipes</h2>
      <p className="text-[11px] leading-relaxed text-zinc-500">
        Every paper snipe is saved with the details it was bought on, and its result once it is sold. The win rate counts finished trades only.
        {server.stored ? ' A copy is kept on the server.' : ' It is kept in this browser.'}
      </p>

      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="panel-inset p-3"><p className="num text-lg font-semibold text-white">{finished}</p><p className="text-[11px] text-zinc-500">finished</p></div>
        <div className="panel-inset p-3"><p className="num text-lg font-semibold text-white">{finished ? `${((wins / finished) * 100).toFixed(0)}%` : 'none yet'}</p><p className="text-[11px] text-zinc-500">win rate</p></div>
        <div className="panel-inset p-3"><p className="num text-lg font-semibold text-white">{open}</p><p className="text-[11px] text-zinc-500">still open</p></div>
      </div>

      {stats.length > 0 && (
        <table className="w-full text-xs">
          <thead><tr className="text-left text-zinc-500"><th className="font-medium">Lane</th><th className="font-medium">Finished</th><th className="font-medium">Win rate</th><th className="text-right font-medium">Result</th></tr></thead>
          <tbody>
            {stats.map((l) => (
              <tr key={l.lane} className="border-t border-white/[0.05] text-zinc-300">
                <td className="py-1.5">{LANE_NAME[l.lane]}</td>
                <td className="num">{l.finished}</td>
                <td className="num">{l.winRatePct == null ? 'none yet' : `${l.winRatePct.toFixed(0)}%`}</td>
                <td className={`num text-right ${l.pnlUsd >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>{formatDollars(l.pnlUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {finished < MIN_TRADES_TO_SUGGEST ? (
        <p className="text-xs text-zinc-400">Suggestions start after {MIN_TRADES_TO_SUGGEST} finished auto snipes. Fewer than that is too few to tell luck from a real pattern, so {MIN_TRADES_TO_SUGGEST - finished} more are needed.</p>
      ) : suggestions.length === 0 ? (
        <p className="text-xs text-zinc-400">No clear pattern yet. Nothing in the finished trades points to a tighter limit that wins more often.</p>
      ) : (
        <ul className="space-y-2">
          {suggestions.map((s) => (
            <li key={s.id} className="panel-inset flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
              <span className="text-zinc-300">{s.text}</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onTuning({ ...tuning, [s.setting]: s.value })}>Apply</button>
            </li>
          ))}
          <li className="text-[11px] text-zinc-500">Based on {finished} finished trades. Past results can still be luck, and nothing changes until you press Apply.</li>
        </ul>
      )}

      {approved.length > 0 && (
        <div className="space-y-1 text-xs">
          <p className="text-zinc-400">Limits you applied:</p>
          {approved.map(([k, v]) => (
            <p key={k} className="flex items-center gap-1.5 text-zinc-300"><CheckCircle className="h-3.5 w-3.5 text-emerald-300" weight="fill" aria-hidden />{SETTING_NAME[k]}: {shown(k, v)} (default {shown(k, DEFAULT_TUNING[k])})</p>
          ))}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onTuning({})}>Go back to the defaults</button>
        </div>
      )}
    </Card>
  );
}
