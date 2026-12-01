// BTC scalp race bot for make.fun's btc-race-4h-20261201-1000.
// Trades CBBTC/USDC on 1-minute bars, long only, starting from 1,000 USDC.
//
// Two layers share one position and one cash balance:
//   Layer 1, trend core: EMA(21) over EMA(60) on closes. While the fast EMA
//   is above the slow one the core buys in 8 tranches of $100, one per bar;
//   while it is below, it sells back in $100 tranches, one per bar. The core
//   may use up to 100% of equity.
//   Layer 2, peak-dip grid: buys $100 when the close falls 25 bps below the
//   running peak close, and sells that tranche when the close rises 25 bps
//   above its own entry price. At most 4 grid tranches open, up to 40% of
//   equity. Grid sells happen before grid buys on each bar.
//
// Orders decided on a bar fill at the next bar's open, so every size is a
// $100 tranche: a full-size round trip would pay ~26-40 bps in fees,
// slippage and price impact, a $100 round trip ~15 bps. Fully deterministic:
// no clock, no environment, no randomness; the only inputs are the bars.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, BuyInput, SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One tranche, in quote units (USDC has 6 decimals): $100. */
const TRANCHE = 100_000_000n;
/** Core layer: at most 8 tranches of $100, up to 100% of equity. */
const CORE_TRANCHES = 8;
const CORE_CAP_BPS = 10_000n;
/** Grid layer: at most 4 tranches of $100, up to 40% of equity. */
const GRID_TRANCHES = 4;
const GRID_CAP_BPS = 4_000n;
/** Grid step: 25 bps below the peak to buy, 25 bps above entry to sell. */
const GRID_STEP_BPS = 25n;
/** Slippage cap on every order, in bps from the latest close. */
const MAX_SLIPPAGE_BPS = 100;
/** Basis points per unit. */
const BPS = 10_000n;

/**
 * Published window lengths (RULES, "Windows"): dev 24 h = 1440 bars, race
 * 4 h = 240 bars. Entries opened 2026-12-01T10:00:00Z; the dev window is the
 * 24 h ending then, so a window whose first close predates the opening is
 * the dev window and any later one is the race window. Orders decided on the
 * window's last batch are rejected (after_end) and can never fill, so this
 * bot sends none there.
 */
const OPENING_MS = 1_796_119_200_000;
const DEV_BARS = 1440;
const RACE_BARS = 240;

/** One EMA: closes seen until it starts, then its value (float64). */
interface Ema {
  span: number;
  sum: number;
  value: number | null;
}

function stepEma(e: Ema, close: number, seen: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.sum += close;
  if (seen >= e.span) e.value = e.sum / e.span;
}

let closesSeen = 0;
const fast: Ema = { span: 21, sum: 0, value: null };
const slow: Ema = { span: 60, sum: 0, value: null };
/** Running peak close (raw price units); reset to the buy price after each grid buy. */
let peak: bigint | null = null;
/** Entry closes of the open grid tranches, oldest first. */
const gridEntries: bigint[] = [];
/** Core purchase notionals still held, in quote units. */
let coreVal = 0n;
/** Grid purchase notionals still held, in quote units. */
let gridVal = 0n;
/** Scales of CBBTC, read from hello. */
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
/** Seq of the window's last batch; -1 until hello arrives. */
let lastSeq = -1;

await runBars({
  onHello(state: BarsState): void {
    const s = state.symbols.get(SYMBOL);
    if (s !== undefined) {
      priceScale = s.price_scale;
      qtyScale = s.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
    const windowBars = state.hello.first_close_ms < OPENING_MS ? DEV_BARS : RACE_BARS;
    lastSeq = state.warmupBars + windowBars - 1;
  },

  onBatch(state: BarsState, batch): (BuyInput | SellInput)[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const closeF = Number(close);
    closesSeen += 1;
    stepEma(fast, closeF, closesSeen);
    stepEma(slow, closeF, closesSeen);
    if (peak === null || close > peak) peak = close;
    // Warm-up batches build history only. The last batch's orders could never
    // fill (the harness rejects them, after_end), so sending none there is
    // PnL-neutral: it changes no fill, only the rejected count.
    const lastBatch = state.seq >= lastSeq;
    if (state.warmingUp || lastBatch) return [];

    const orders: (BuyInput | SellInput)[] = [];
    // This reply's own budgets: buys share the cash, sells share the position.
    let cashLeft = state.cash;
    let posQtyLeft = state.positions.get(SYMBOL)?.qty ?? 0n;

    /** Qty worth `amount` quote units at the latest close, plus one unit so the value clears the $100 minimum. */
    function qtyFor(amount: bigint): bigint {
      return (amount * 10n ** BigInt(qtyScale + priceScale)) / (close * 10n ** BigInt(quoteScale)) + 1n;
    }

    /** Sell $100 worth, or the whole remaining position when it is worth $100 or less. */
    function sellTranche(layer: 'core' | 'grid'): void {
      if (posQtyLeft === 0n) return;
      const posValue = state.value(SYMBOL, posQtyLeft);
      let qty: bigint;
      let emptied = false;
      if (posValue <= TRANCHE) {
        qty = posQtyLeft;
        emptied = true;
      } else {
        qty = qtyFor(TRANCHE);
        if (qty >= posQtyLeft) {
          qty = posQtyLeft;
          emptied = true;
        }
      }
      if (qty === 0n) return;
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      posQtyLeft -= qty;
      if (emptied) {
        // Nothing is held any more, whichever layer owned it.
        coreVal = 0n;
        gridVal = 0n;
        gridEntries.length = 0;
      } else if (layer === 'core') {
        coreVal -= TRANCHE;
      } else {
        gridVal -= TRANCHE;
      }
    }

    function buyTranche(layer: 'core' | 'grid'): void {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= TRANCHE;
      if (layer === 'core') coreVal += TRANCHE;
      else gridVal += TRANCHE;
    }

    // Layer 2 sells first: every tranche 25 bps above its own entry goes.
    for (const entry of [...gridEntries]) {
      if (posQtyLeft === 0n) break;
      if (close * BPS >= entry * (BPS + GRID_STEP_BPS)) {
        const i = gridEntries.indexOf(entry);
        if (i >= 0) gridEntries.splice(i, 1);
        sellTranche('grid');
      }
    }

    // Layer 1: trend core, one $100 tranche per bar. The trend is up once both
    // EMAs are defined and the fast one is above the slow one, which also
    // covers the cold start where both first become defined already crossed.
    const trendUp = fast.value !== null && slow.value !== null && fast.value > slow.value;
    if (trendUp) {
      const room = state.equity - coreVal;
      if (coreVal < BigInt(CORE_TRANCHES) * TRANCHE && room >= TRANCHE && cashLeft >= TRANCHE) {
        buyTranche('core');
      }
    } else if (coreVal > 0n) {
      sellTranche('core');
    }

    // Layer 2 buy: 25 bps below the running peak, then the peak resets to the buy price.
    if (
      gridEntries.length < GRID_TRANCHES &&
      peak !== null &&
      close * BPS <= peak * (BPS - GRID_STEP_BPS) &&
      (state.equity * GRID_CAP_BPS) / BPS - gridVal >= TRANCHE &&
      cashLeft >= TRANCHE
    ) {
      buyTranche('grid');
      gridEntries.push(close);
      peak = close;
    }

    return orders;
  },
});
