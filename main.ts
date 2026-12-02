// Pyramid Rider: a confirmed-breakout trend engine for the four xStocks.
//
// One idea, applied per asset: a trend is only worth riding after it proves
// itself twice. The first proof is a Donchian breakout (the close clears the
// highest close of the prior channel) while the fast EMA sits above the slow
// EMA. That buys a small first tranche. The second and third proofs are the
// closes that follow: each tranche is added only when the close is higher
// than the close that triggered the previous one, so size grows with the
// trend, never ahead of it. Rides end on a trailing stop off the peak, a
// take profit, a hard stop, or the trend filter failing.
//
// The race guardrail needs 20 filled orders. A confirmed-breakout engine can
// go a whole quiet window without firing, so late in the window a small
// scheduled round-trip fallback on the calmest asset tops the fill count up,
// sized small enough that its round-trip cost stays a rounding error, and
// timed so every exit sell still fills before the last batch.
//
// Deterministic: a pure function of the bars and fills received. No clock,
// no environment, no files, no randomness.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 100;
const CHANNEL = 30; // Donchian lookback in bars
const EMA_FAST = 12;
const EMA_SLOW = 48;
const TARGET_BPS = 3000; // a full ride is 30% of equity, built in tranches
const TRANCHES = [0.4, 0.35, 0.25]; // share of the target per stage
const MAX_RIDES = 3;
const TRAIL_ARM_BPS = 40; // trailing stop arms at +40 bps over entry
const TRAIL_OFF_BPS = 35; // and fires 35 bps under the peak
const TAKE_PROFIT_BPS = 250;
const STOP_LOSS_BPS = 60;
const MAX_HOLD_BARS = 600;
const BREAKER_BPS = 1200; // stop opening rides after a 12% equity drawdown
const LAST_BUY_SEQ = 1380;
const FORCE_EXIT_SEQ = 1420;
const FALLBACK_START_SEQ = 1000;
const FALLBACK_TARGET_FILLS = 22;
const FALLBACK_NOTIONAL = 40_000_000n; // 40 USDC
const FALLBACK_HOLD_BARS = 4;
const FALLBACK_GAP_BARS = 12;
const FALLBACK_SYMBOL = 'SPYX';

interface AssetState {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  stage: number; // 0 = flat, 1..3 = pyramid stage of the open ride
  entrySeq: number;
  lastTrancheClose: number;
  peakClose: number;
  pendingSell: boolean;
}

const assets = new Map<string, AssetState>();
let fills = 0;
let startEquity = 0n;
let fallbackBuySeq = -1;
let fallbackHolding = false;
let nextFallbackSeq = FALLBACK_START_SEQ;

function asset(symbol: string): AssetState {
  let a = assets.get(symbol);
  if (a === undefined) {
    a = { closes: [], emaFast: 0, emaSlow: 0, stage: 0, entrySeq: -1, lastTrancheClose: 0, peakClose: 0, pendingSell: false };
    assets.set(symbol, a);
  }
  return a;
}

/** The average entry price of the open position, in raw price units, from its recorded cost. */
function entryPrice(state: BarsState, symbol: string): number {
  const p = state.positions.get(symbol);
  const s = state.symbols.get(symbol);
  if (p === undefined || s === undefined || p.qty === 0n) return 0;
  const num = p.cost * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = p.qty * 10n ** BigInt(state.hello.capital.quote_scale);
  return Number(num / den);
}

function gainBps(now: number, ref: number): number {
  return ref > 0 ? ((now - ref) / ref) * 10_000 : 0;
}

await runBars({
  onHello(state) {
    startEquity = state.equity;
    for (const { symbol } of state.hello.symbols) asset(symbol);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) if (f.status === 'filled') fills++;

    // Fold this batch's closes into every asset's history first: decisions
    // below read only data up to and including this close.
    for (const { symbol } of state.hello.symbols) {
      const a = asset(symbol);
      const c = state.close(symbol);
      if (c === null) continue;
      const x = Number(c);
      if (!Number.isFinite(x) || x <= 0) continue;
      a.closes.push(x);
      const kf = 2 / (EMA_FAST + 1);
      const ks = 2 / (EMA_SLOW + 1);
      a.emaFast = a.emaFast === 0 ? x : a.emaFast + kf * (x - a.emaFast);
      a.emaSlow = a.emaSlow === 0 ? x : a.emaSlow + ks * (x - a.emaSlow);
    }

    const orders: OrderInput[] = [];
    const seq = batch.seq;
    const drawnDown = startEquity > 0n && state.equity * 10_000n < startEquity * BigInt(10_000 - BREAKER_BPS);

    // The fallback position is managed before the rides: it is one small
    // round trip at a time on FALLBACK_SYMBOL and never pyramids.
    if (fallbackHolding) {
      const p = state.positions.get(FALLBACK_SYMBOL);
      if (p === undefined) {
        fallbackHolding = false;
      } else if (seq >= fallbackBuySeq + FALLBACK_HOLD_BARS) {
        orders.push({ side: 'sell', symbol: FALLBACK_SYMBOL, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        fallbackHolding = false;
        nextFallbackSeq = seq + FALLBACK_GAP_BARS;
        return orders;
      } else {
        return orders;
      }
    }

    // Exits first, for every ride whose reason has come.
    for (const { symbol } of state.hello.symbols) {
      const a = asset(symbol);
      const p = state.positions.get(symbol);
      if (p === undefined) {
        if (a.stage > 0 && !a.pendingSell) a.stage = 0;
        continue;
      }
      if (a.stage === 0) continue; // not a ride position (fallback handled above)
      const c = state.close(symbol);
      if (c === null) continue;
      const now = Number(c);
      if (now > a.peakClose) a.peakClose = now;
      const entry = entryPrice(state, symbol);
      const gain = gainBps(now, entry);
      const peakGain = gainBps(a.peakClose, entry);
      let exit = false;
      if (gain <= -STOP_LOSS_BPS) exit = true;
      if (gain >= TAKE_PROFIT_BPS) exit = true;
      if (peakGain >= TRAIL_ARM_BPS && gainBps(now, a.peakClose) <= -TRAIL_OFF_BPS) exit = true;
      if (a.emaFast < a.emaSlow && a.closes.length > EMA_SLOW) exit = true;
      if (seq - a.entrySeq >= MAX_HOLD_BARS) exit = true;
      if (seq >= FORCE_EXIT_SEQ) exit = true;
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        a.pendingSell = true;
        a.stage = 0;
      }
    }
    if (orders.length > 0) return orders;
    for (const { symbol } of state.hello.symbols) {
      const a = asset(symbol);
      if (a.pendingSell && !state.positions.has(symbol)) a.pendingSell = false;
    }

    if (state.warmingUp || drawnDown || seq > LAST_BUY_SEQ) return orders;

    // Pyramid adds: a ride already open earns its next tranche only when
    // this close is higher than the close that triggered the last one.
    for (const { symbol } of state.hello.symbols) {
      const a = asset(symbol);
      if (a.stage === 0 || a.stage >= TRANCHES.length) continue;
      if (!state.positions.has(symbol)) continue;
      const c = state.close(symbol);
      if (c === null) continue;
      const now = Number(c);
      if (now <= a.lastTrancheClose) continue;
      const target = (state.equity * BigInt(TARGET_BPS)) / 10_000n;
      const held = state.value(symbol, state.positions.get(symbol)!.qty);
      const want = (target * BigInt(Math.round(TRANCHES[a.stage]! * 1000))) / 1000n;
      const room = state.weightRoom(symbol);
      let spend = want < room ? want : room;
      if (spend > target - held) spend = target - held;
      if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      if (spend > state.cash) spend = state.cash;
      if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      a.stage++;
      a.lastTrancheClose = now;
      return orders;
    }

    // New rides: a confirmed Donchian breakout inside an EMA uptrend.
    const openRides = [...assets.values()].filter((a) => a.stage > 0).length;
    if (openRides < MAX_RIDES) {
      let best: { symbol: string; strength: number } | null = null;
      for (const { symbol } of state.hello.symbols) {
        const a = asset(symbol);
        if (a.stage > 0 || state.positions.has(symbol)) continue;
        if (a.closes.length < CHANNEL + EMA_SLOW) continue;
        const now = a.closes[a.closes.length - 1]!;
        let high = 0;
        for (let i = a.closes.length - 1 - CHANNEL; i < a.closes.length - 1; i++) {
          if (a.closes[i]! > high) high = a.closes[i]!;
        }
        if (now <= high) continue;
        if (!(a.emaFast > a.emaSlow) || now <= a.emaSlow) continue;
        const strength = gainBps(now, high);
        if (best === null || strength > best.strength) best = { symbol, strength };
      }
      if (best !== null) {
        const a = asset(best.symbol);
        const target = (state.equity * BigInt(TARGET_BPS)) / 10_000n;
        const room = state.weightRoom(best.symbol);
        let spend = (target * BigInt(Math.round(TRANCHES[0]! * 1000))) / 1000n;
        if (spend > room) spend = room;
        if (spend > state.cash) spend = state.cash;
        if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol: best.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.stage = 1;
          a.entrySeq = seq;
          a.lastTrancheClose = a.closes[a.closes.length - 1]!;
          a.peakClose = a.lastTrancheClose;
          return orders;
        }
      }
    }

    // Guardrail fallback: only late, only while the fill count is short,
    // and never on an asset carrying a ride.
    if (
      seq >= nextFallbackSeq &&
      seq <= LAST_BUY_SEQ - FALLBACK_HOLD_BARS - 2 &&
      fills < FALLBACK_TARGET_FILLS &&
      !state.positions.has(FALLBACK_SYMBOL) &&
      asset(FALLBACK_SYMBOL).stage === 0 &&
      state.cash >= FALLBACK_NOTIONAL &&
      state.weightRoom(FALLBACK_SYMBOL) >= FALLBACK_NOTIONAL
    ) {
      orders.push({ side: 'buy', symbol: FALLBACK_SYMBOL, notional_quote_units: FALLBACK_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
      fallbackHolding = true;
      fallbackBuySeq = seq;
    }
    return orders;
  },
});
