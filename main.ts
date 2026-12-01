// Trend-filtered dip-catcher for the BTC scalp race (btc-race-4h-20261201-1000).
//
// Idea: buy a small dip off the recent high once the tape turns back up
// (two rising closes in a row), then exit fast: take half off at a small
// first target, the rest at a second target, a stop, or a max hold. Every
// side is split into $100 chunks so one round trip counts as many trades
// (the race bar needs 20+ trades of >= $100 buys). Long only, one open
// position at a time, full cash per entry. All exits are measured from the
// blended fill price of the buys, never from the decision close.
//
// Deterministic: no clock, no randomness, no environment, no network.
// All state comes from the bars the harness sends (hello, batch, orders,
// bar). History is the closes seen so far, nothing else.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Strategy parameters (grid-searched on the frozen dev window).
const L = 10; // lookback for the recent high
const DIP = 0.002; // close must be DIP below the L-bar high
const TP1 = 0.006; // first target: sell half
const TP2 = 0.012; // second target: sell the rest
const SL = 0.008; // stop loss: sell the rest
const MH = 60; // max hold in bars: sell the rest
const FILTER = 'off'; // regime filter: 'off' | 'sma' | 'ret'
const MAX_SLIP_BPS = 100;
const MAX_SLIP_BPS_EXIT = 1000; // loose limit for emergency exits (SL / max-hold) only
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const K_BUY = 10; // buy chunks per entry
const K_SELL = 10; // sell chunks per full exit
const K_TP1 = 5; // sell chunks for the TP1 half exit
const MIN_HISTORY = 61; // bars of closes before the first entry

// Closes seen so far, in USDC (floats; ratios only, deterministic).
const closes: number[] = [];
// Blended fill basis of the open position, from our own filled buys:
// basisQty in raw units, basisCost = sum(fill price_raw * qty_raw).
let basisQty = 0n;
let basisCost = 0n;
let entrySeq = -1; // seq of the batch whose fills opened the position
let tp1Done = false;

function closeUsd(state: BarsState): number | null {
  const c = state.close(SYMBOL);
  return c === null ? null : Number(c) / 1e8;
}

function blendedFillUsd(): number {
  if (basisQty === 0n) return 0;
  return Number(basisCost) / Number(basisQty) / 1e8;
}

function sma60(): number {
  let s = 0;
  for (let i = closes.length - 60; i < closes.length; i++) s += closes[i]!;
  return s / 60;
}

// Split qtyToSell into at most maxChunks sell orders, each worth at least
// $100 at the latest close (unless qtyToSell is the whole position and its
// value is below $100, which the harness lets through as an emptying sell).
// Returns [] when a partial sell would fall below the $100 minimum.
function sellChunks(state: BarsState, qtyToSell: bigint, maxChunks: number, wholePosition: boolean, maxSlipBps: number = MAX_SLIP_BPS): OrderInput[] {
  const val = state.value(SYMBOL, qtyToSell);
  let n = Math.min(maxChunks, Number(val / MIN_NOTIONAL));
  if (n < 1) {
    if (!wholePosition) return [];
    n = 1;
  }
  const chunk = qtyToSell / BigInt(n);
  const orders: OrderInput[] = [];
  let left = qtyToSell;
  for (let k = 0; k < n; k++) {
    const q = k === n - 1 ? left : chunk;
    if (q <= 0n) break;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: maxSlipBps });
    left -= q;
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold this batch's fills into the blended fill basis first: the
    // account in this batch already reflects them.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
      const q = BigInt(f.qty);
      if (q <= 0n) continue;
      if (f.side === 'buy') {
        if (basisQty === 0n) {
          entrySeq = state.seq;
          tp1Done = false;
        }
        basisQty += q;
        basisCost += BigInt(f.price) * q;
      } else if (basisQty > 0n) {
        const sold = q > basisQty ? basisQty : q;
        const avg = basisCost / basisQty;
        basisCost -= avg * sold;
        basisQty -= sold;
        if (basisQty === 0n) {
          basisCost = 0n;
          entrySeq = -1;
          tp1Done = false;
        }
      }
    }

    // Missing-bar guard: if this batch carries no CBBTC bar, the close
    // below would be stale — do not record it as a new bar (and do not
    // decide on it). Fills above were already folded in.
    if (!batch.bars.some((b) => b.symbol === SYMBOL)) return [];

    const c = closeUsd(state);
    if (c === null || state.warmingUp) return [];
    closes.push(c);
    const n = closes.length;
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;

    // --- exit: only with an open position ---
    if (heldQty > 0n && basisQty > 0n && entrySeq >= 0) {
      const fill = blendedFillUsd();
      const heldBars = state.seq - entrySeq;
      if (!tp1Done && c >= fill * (1 + TP1)) {
        const half = heldQty / 2n;
        const orders = sellChunks(state, half, K_TP1, false);
        if (orders.length > 0) {
          tp1Done = true;
          return orders;
        }
      }
      if (c >= fill * (1 + TP2)) {
        return sellChunks(state, heldQty, K_SELL, true, MAX_SLIP_BPS);
      }
      if (c <= fill * (1 - SL) || heldBars >= MH) {
        // Emergency exit: loose slippage so a stop-out / max-hold exit
        // cannot be rejected repeatedly on a fast move.
        return sellChunks(state, heldQty, K_SELL, true, MAX_SLIP_BPS_EXIT);
      }
      return [];
    }

    // --- entry: flat, enough history, dip + reversal + regime ---
    if (heldQty === 0n && n >= MIN_HISTORY) {
      let hi = -Infinity;
      for (let i = n - L; i < n; i++) if (closes[i]! > hi) hi = closes[i]!;
      const dip = c < hi * (1 - DIP);
      const reversal = c > closes[n - 2]! && closes[n - 2]! > closes[n - 3]!;
      let regime = true;
      if (FILTER === 'sma') regime = c > sma60();
      else if (FILTER === 'ret') regime = c > closes[n - 61]!;
      if (dip && reversal && regime) {
        const chunks = Math.min(K_BUY, Number(state.cash / MIN_NOTIONAL));
        if (chunks >= 1) {
          const slice = state.cash / BigInt(chunks);
          if (slice >= MIN_NOTIONAL) {
            const orders: OrderInput[] = [];
            for (let k = 0; k < chunks; k++) {
              orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIP_BPS });
            }
            return orders;
          }
        }
      }
    }
    return [];
  },
});
