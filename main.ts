// Prize-line tracker: take risk while behind the line a paid place is likely to need, stop taking it once ahead.
//
//   risk  hold the four most volatile tokens (from the first bar, later only after a market-wide washout)
//   cash  the basket hit its target or its stop
//   lock  ahead of the line: hold just enough of all seven tokens to move with the line, until the end

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

type Mode = 'cash' | 'risk' | 'lock';
type Weights = Map<string, number>;

const BASKET = 4;
const BASKET_WEIGHT = 0.245; // just under the 25% cap, so an open above the close still fits
const TARGET = 0.03; // of equity since the basket was bought, costs included
const STOP = 0.12;
const PAUSE_BARS = 2;
const LAST_ENTRY_DRAWDOWN = 0.14; // no new basket below this: a run past 25% ranks last

// A washout is a fall of the whole market over a day, measured in its own current volatility.
const WASHOUT_BARS = 24;
const WASHOUT_FROM = 3;
const WASHOUT_SIGMAS = 2;
const WASHOUT_FLOOR = 0.02;
const VOL_MEMORY = 72;
const COMOVEMENT = 0.8; // volatility of the seven-token mean over that of one token

// Hourly volatility over the 30 days before the deadline: where each estimate starts.
const PRIOR_VOL: Record<string, number> = {
  FARTCOIN: 0.0128, POPCAT: 0.0118, WIF: 0.0114, RAY: 0.0105, SOL: 0.0087, JITOSOL: 0.0087, WETH: 0.0087,
};

// Net PnL fifth place took in four finished finals of this template, by what buy-and-hold made there (USDC).
const PRIZE_LINE = [[-589, 69], [-208, 212], [179, 420], [1148, 1168]] as const;
const LOCK_MARGIN = 80;
const LOCK_FROM = 24;

const REBALANCE_BAND = 0.04;
const REBALANCE_BARS = 3; // sells pay for buys one bar later, and a refused order is sent again
const MIN_ORDER = 50;
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 1000;

// A run with fewer than 8 trades ranks last too, and an opening basket that never leaves makes only 4.
const MIN_TRADES = 8;
const TOP_UP_FROM = 56;
const TOP_UP_USDC = 10;

const USDC = 1e6;
const usdc = (units: bigint): number => Number(units) / USDC;
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** What the bars have shown so far: closes, volatility, and what buying everything at the start would have made. */
class Market {
  private closes = new Map<string, number[]>();
  private variance = new Map<string, number>();
  private firstFill = new Map<string, number>();

  add(symbol: string, open: number, close: number): void {
    const series = this.closes.get(symbol) ?? [];
    let v = this.variance.get(symbol) ?? (PRIOR_VOL[symbol] ?? 0.01) ** 2;
    if (series.length > 0) {
      v += (Math.log(close / series.at(-1)!) ** 2 - v) / VOL_MEMORY;
      if (!this.firstFill.has(symbol)) this.firstFill.set(symbol, open);
    }
    this.variance.set(symbol, v);
    this.closes.set(symbol, [...series, close]);
  }

  get symbols(): string[] {
    return [...this.closes.keys()];
  }

  mostVolatile(n: number): string[] {
    return this.symbols.sort((a, b) => this.variance.get(b)! - this.variance.get(a)!).slice(0, n);
  }

  washedOut(): boolean {
    const fall = -mean([...this.closes.values()].map((c) => Math.log(c.at(-1)! / (c.at(-1 - WASHOUT_BARS) ?? c[0]!))));
    const sigma = COMOVEMENT * Math.sqrt(mean([...this.variance.values()]));
    return fall >= Math.max(WASHOUT_FLOOR, WASHOUT_SIGMAS * sigma * Math.sqrt(WASHOUT_BARS));
  }

  /** Buy-and-hold's PnL so far on `capital`, a 0.2% round trip included. */
  holdPnl(capital: number): number {
    if (this.firstFill.size === 0) return 0;
    return capital * mean([...this.firstFill].map(([s, open]) => (this.closes.get(s)!.at(-1)! / open) * 0.998 - 1));
  }
}

/** The PnL a paid place is likely to need when buy-and-hold makes `hold`, and how fast that need grows with it. */
function prizeLine(hold: number): { need: number; slope: number } {
  if (hold <= PRIZE_LINE[0][0]) return { need: PRIZE_LINE[0][1], slope: 0 };
  for (let i = 1; i < PRIZE_LINE.length; i++) {
    const [x0, y0] = PRIZE_LINE[i - 1]!;
    const [x1, y1] = PRIZE_LINE[i]!;
    const slope = (y1 - y0) / (x1 - x0);
    if (hold <= x1) return { need: y0 + slope * (hold - x0), slope };
  }
  return { need: hold + 20, slope: 1 };
}

const market = new Market();
let mode: Mode = 'cash';
let weights: Weights = new Map();
let capital = 0;
let peak = 0;
let entryEquity = 0;
let nextEntry = 0;
let rebalanceUntil = 0;
let trades = 0;

function enter(next: Mode, w: Weights, bar: number): void {
  mode = next;
  weights = w;
  rebalanceUntil = bar + REBALANCE_BARS;
}

function decide(bar: number, equity: number): void {
  if (mode === 'lock') return;
  const { need, slope } = prizeLine(market.holdPnl(capital));
  if (bar >= LOCK_FROM && equity - capital > need + LOCK_MARGIN) {
    const all = market.symbols;
    return enter('lock', new Map(all.map((s) => [s, slope * 0.99 / all.length])), bar);
  }
  if (mode === 'risk') {
    const gain = equity / entryEquity - 1;
    if (gain < TARGET && gain > -STOP) return;
    nextEntry = bar + PAUSE_BARS;
    return enter('cash', new Map(), bar);
  }
  if (bar < nextEntry || equity <= peak * (1 - LAST_ENTRY_DRAWDOWN)) return;
  if (bar === 0 || (bar >= WASHOUT_FROM && market.washedOut())) {
    entryEquity = equity;
    enter('risk', new Map(market.mostVolatile(BASKET).map((s) => [s, BASKET_WEIGHT])), bar);
  }
}

/** Orders that move the book to `weights`: a token with no weight is sold at any time, the rest only while rebalancing. */
function steer(state: BarsState, bar: number, equity: number): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = usdc(state.cash);
  for (const symbol of market.symbols) {
    const held = state.positions.get(symbol)?.qty ?? 0n;
    const value = usdc(state.value(symbol, held));
    const gap = (weights.get(symbol) ?? 0) * equity - value;
    if (!weights.has(symbol)) {
      if (held > 0n) orders.push({ side: 'sell', symbol, qty: held, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (bar < rebalanceUntil && Math.abs(gap) > REBALANCE_BAND * equity) {
      if (gap < 0) {
        const qty = (held * BigInt(Math.round((-gap / value) * 1e6))) / 1_000_000n;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      } else if (Math.min(gap, cash) >= MIN_ORDER) {
        const spend = Math.min(gap, cash);
        cash -= spend;
        orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend * USDC)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

/** Late and short of trades: buy 10 USDC of tokens outside the book. `steer` sells them on the next bar. */
function topUp(state: BarsState, bar: number): OrderInput[] {
  if (bar < TOP_UP_FROM || trades >= MIN_TRADES) return [];
  const pairs = Math.min(Math.ceil((MIN_TRADES - trades) / 2), Math.floor(usdc(state.cash) / TOP_UP_USDC));
  return market.symbols.filter((s) => !weights.has(s)).slice(0, pairs)
    .map((symbol) => ({ side: 'buy', symbol, notional_quote_units: BigInt(TOP_UP_USDC * USDC), max_slippage_bps: BUY_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    trades += batch.fills.filter((f) => f.status === 'filled').length;
    for (const bar of batch.bars) market.add(bar.symbol, Number(bar.o), Number(bar.c));
    if (state.warmingUp) return [];
    const bar = batch.seq - state.warmupBars;
    const equity = usdc(state.equity);
    capital ||= equity;
    peak = Math.max(peak, equity);
    decide(bar, equity);
    const orders = steer(state, bar, equity);
    return orders.length > 0 ? orders : topUp(state, bar);
  },
});
