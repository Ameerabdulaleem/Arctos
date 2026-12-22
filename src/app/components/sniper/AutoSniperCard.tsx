import { CircleNotch, Lightning, Pause, Play } from '@phosphor-icons/react';
import { AUTO_EXIT_PLAN, describeLanePlan, LAUNCH_EXIT_PLAN } from '../../lib/exitPlan';
import { timeAgo } from '../../lib/format';
import type { AutoLanes, AutoStrategy } from '../../lib/walletSnipes';
import { Card, IconTile } from '../ui/common';
import { LANE_LABEL, type AutoEvent, type ScanSummary } from './useAutoSniper';

const LANES: Array<[keyof AutoLanes, string, string]> = [
  ['launch', 'New launches', 'Tokens 5 to 60 minutes old, bought only when the contract check passes, mint and freeze authority are off, liquidity is burned or locked, the top 10 wallets hold under 30% and the developer under 5%.'],
  ['curve', 'Pre bond tokens', 'Tokens still on a launchpad bonding curve (Pump.fun, LetsBonk, Four.meme and the rest), between 15% and 85% of the way, with many different buyers and the same holder and contract checks.'],
  ['trending', 'Trending and older tokens', 'The busiest pools and DexScreener lists, up to 7 days old, with real trading and the same contract checks. Off unless you switch it on.'],
];

const TONE: Record<AutoEvent['tone'], string> = {
  buy: 'text-emerald-300', sell: 'text-blue-300', skip: 'text-zinc-400', info: 'text-zinc-300', error: 'text-rose-300',
};

export function AutoSniperCard({ on, onToggle, canRun, whyNot, strategy, onStrategy, lanes, onLanes, paperMode, scope, budget, events, summary, scanning }: {
  on: boolean;
  onToggle: () => void;
  canRun: boolean;
  whyNot?: string;
  strategy: AutoStrategy;
  onStrategy: (s: AutoStrategy) => void;
  lanes: AutoLanes;
  onLanes: (l: AutoLanes) => void;
  /** Lane exit plans and smaller sizes apply to paper snipes. */
  paperMode: boolean;
  /** The chains it covers. */
  scope?: React.ReactNode;
  /** The budget fields for the current mode. */
  budget: React.ReactNode;
  events: AutoEvent[];
  summary: ScanSummary | null;
  scanning: boolean;
}) {
  return (
    <Card className="space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2.5 font-semibold text-white"><IconTile tone="amber" size="sm"><Lightning /></IconTile>Auto sniping</h2>
        <button type="button" onClick={onToggle} disabled={!canRun && !on} aria-pressed={on} title={whyNot} className={`btn h-10 px-5 ${on ? 'btn-buy' : 'btn-secondary'}`}>
          {on ? <Pause className="h-4 w-4" weight="fill" aria-hidden /> : <Play className="h-4 w-4" weight="fill" aria-hidden />}
          {on ? 'Auto sniping on' : 'Start auto sniping'}
        </button>
      </div>
      {!canRun && !on && whyNot && <p className="text-xs text-amber-200">{whyNot}</p>}

      <div role="radiogroup" aria-label="How tokens are picked" className="grid gap-2 sm:grid-cols-2">
        {([
          ['smart', 'Automatic filter', 'Picks new launches and pre bond tokens for you, each through strict safety checks, and never a token that already pumped hard or is dumping.'],
          ['filters', 'My filters', 'Buys only launchpad tokens that pass every filter you set below. Strict filters can mean long waits between buys.'],
        ] as const).map(([id, title, text]) => (
          <button key={id} type="button" role="radio" aria-checked={strategy === id} onClick={() => onStrategy(id)}
            className={`rounded-xl border p-3 text-left transition ${strategy === id ? 'border-blue-300/50 bg-blue-400/10' : 'border-white/[0.07] bg-white/[0.03] hover:border-white/20'}`}>
            <p className="text-sm font-semibold text-white">{title}</p>
            <p className="mt-1 text-[11px] leading-snug text-zinc-400">{text}</p>
          </button>
        ))}
      </div>

      {strategy === 'smart' && (
        <fieldset className="space-y-2">
          <legend className="mb-1 text-xs font-medium text-zinc-300">What the automatic filter buys</legend>
          {LANES.map(([id, title, text]) => {
            const checked = lanes[id];
            const onlyOne = checked && Object.values(lanes).filter(Boolean).length === 1;
            return (
              <label key={id} className={`flex cursor-pointer gap-3 rounded-xl border p-3 ${checked ? 'border-emerald-300/40 bg-emerald-400/[0.06]' : 'border-white/[0.07] bg-white/[0.03]'}`}>
                <input type="checkbox" className="mt-0.5 h-4 w-4 accent-emerald-400" checked={checked} disabled={onlyOne}
                  onChange={(e) => onLanes({ ...lanes, [id]: e.target.checked })} />
                <span>
                  <span className="block text-sm font-semibold text-white">{title}</span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-zinc-400">{text}</span>
                </span>
              </label>
            );
          })}
          {paperMode && (
            <div className="panel-inset space-y-1 p-3 text-[11px] leading-snug text-zinc-400">
              <p><span className="font-medium text-zinc-200">New launches and pre bond:</span> half your snipe size. {describeLanePlan(LAUNCH_EXIT_PLAN)}</p>
              <p><span className="font-medium text-zinc-200">Trending:</span> {describeLanePlan(AUTO_EXIT_PLAN)}</p>
              <p>Snipes you pick yourself, and snipes bought with your own filters, keep your exit plan as you set it.</p>
            </div>
          )}
          <p className="text-[11px] leading-snug text-amber-200/80">The earliest entries carry the most rug risk of any trade. These checks cut it down, they cannot remove it.</p>
        </fieldset>
      )}

      {scope}
      {budget}

      {summary && (
        <div className="panel-inset space-y-1 p-3 text-xs">
          <p className="flex items-center gap-1.5 text-zinc-300">
            {scanning && <CircleNotch className="h-3.5 w-3.5 animate-spin" aria-hidden />}
            Last scan {timeAgo(summary.at)}: {summary.scanned} tokens, {summary.passed} passed{summary.best ? `, best ${summary.best.symbol}` : ''}.
          </p>
          {summary.lanes && Object.keys(summary.lanes).length > 0 && (
            <p className="text-zinc-500">
              Looked at {Object.entries(summary.lanes).map(([lane, n]) => `${n} ${LANE_LABEL[lane as keyof typeof LANE_LABEL]}`).join(', ')}{summary.checks ? `, ${summary.checks} new contract checks` : ''}.
            </p>
          )}
          {summary.skipped.length > 0 && <p className="text-zinc-500">Skipped: {summary.skipped.map(([why, n]) => `${n} ${why}`).join(', ')}.</p>}
        </div>
      )}

      {events.length > 0 && (
        <ul className="max-h-48 space-y-1 overflow-y-auto text-xs" aria-label="Auto sniper activity">
          {events.map((e) => (
            <li key={e.id} className="flex gap-2"><span className="num shrink-0 text-zinc-600">{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span><span className={TONE[e.tone]}>{e.text}</span></li>
          ))}
        </ul>
      )}
      <p className="text-[11px] leading-relaxed text-zinc-500">Scans every 20 seconds while this page is open and on screen. It pauses when you switch tabs or your phone locks. No filter can promise winning trades: most new tokens lose value, so keep the budget to what you can afford to lose.</p>
    </Card>
  );
}
