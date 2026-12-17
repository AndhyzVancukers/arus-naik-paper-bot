// Arus Naik: a deterministic paper-trading bot for the pump.fun replay.
//
// Idea, after grading two gentler momentum versions on the dev window and
// losing on both: a mild burst is usually the top, but an already-funded
// curve (tens of SOL of real reserve) that has just gone near-vertical with
// many distinct buyers tends to keep running for another minute or two.
// So the bot only buys that established parabolic move, once per coin, and
// leaves fast: a hard take-profit, a tight trailing stop, a stop-loss, and
// a short time stop. Late in the window, if it has not yet round-tripped
// enough distinct coins for the guardrail, it fills the gap with small
// tickets on milder moves. Every decision is a pure function of the
// hello/batch stream, so two runs agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, TradeEventRecord } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry filters, tuned on the dev window and kept deliberately plain.
const WINDOW_SLOTS = 110; // look-back for the burst, about a minute of slots
const MIN_REAL_SOL = 28; // an established curve, not a fresh launch
const MAX_REAL_SOL = 78; // still on the curve, short of completion
const MIN_BUY_SOL = 2.0; // buy volume inside the window
const MIN_BUY_SELL_RATIO = 1.0;
const MIN_UNIQUE_BUYERS = 8;
const MIN_WINDOW_GAIN = 0.38; // near-vertical already: that is the signal
const MAX_WINDOW_GAIN = 3.0;
const TICKET_SOL = 1.20;
const RESERVE_FRACTION = 0.009; // stay under the 1%-of-real-reserve order cap
const MIN_TICKET_SOL = 0.05;
const BUY_SLIPPAGE_BPS = 1000;

// Guardrail filler: after this many slots, if distinct round trips are
// still short of the bar, accept milder moves at a small ticket.
const FILLER_AFTER_SLOTS = 26000;
const FILLER_DISTINCT_TARGET = 22;
const FILLER_MIN_REAL_SOL = 16;
const FILLER_MIN_GAIN = 0.15;
const FILLER_TICKET_SOL = 0.09;

// Exit rules.
const TAKE_PROFIT = 0.60;
const TRAIL_ARM = 0.25; // trailing stop arms once this far ahead
const TRAIL_GIVEBACK = 0.15; // and fires after giving back this much from peak
const STOP_LOSS = -0.14;
const MAX_HOLD_SLOTS = 900;
const DEAD_SLOTS = 180; // no trade for this long: leave
const SELL_SLIPPAGE_BPS = 3000;
const REENTRY_COOLDOWN_SLOTS = 4000;

// Scale-in was tried on the dev window (extra tickets while a ride is
// ahead) and graded worse than a single ticket, so it stays off.
const SCALE_IN_MAX_BUYS = 1;
const SCALE_IN_GAP_SLOTS = 40;
const SCALE_IN_MAX_COST_SOL = 1.4;
const SCALE_IN_MIN_GAIN = 0.04;

interface TradeMark {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinWatch {
  trades: TradeMark[];
  lastTradeSlot: number;
  lastPrice: number;
  everTraded: boolean;
  cooldownUntil: number;
}

interface OpenRide {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  selling: boolean;
  buys: number;
  lastBuySlot: number;
}

const watches = new Map<string, CoinWatch>();
const rides = new Map<string, OpenRide>();
const distinctTraded = new Set<string>();
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function watchFor(mint: string): CoinWatch {
  let watch = watches.get(mint);
  if (!watch) {
    watch = { trades: [], lastTradeSlot: -1, lastPrice: 0, everTraded: false, cooldownUntil: -1 };
    watches.set(mint, watch);
  }
  return watch;
}

function recordTrade(event: TradeEventRecord): void {
  const watch = watchFor(event.mint);
  const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
  watch.trades.push({
    slot: event.slot,
    isBuy: event.is_buy,
    sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
    user: event.user,
    price,
  });
  watch.lastTradeSlot = event.slot;
  if (price > 0) watch.lastPrice = price;
  // Keep only a little more than the entry window; older marks never vote.
  const cutoff = event.slot - WINDOW_SLOTS * 2;
  while (watch.trades.length > 0 && watch.trades[0].slot < cutoff) watch.trades.shift();
}

interface Burst {
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  gain: number;
  lastIsBuy: boolean;
}

function burstOf(watch: CoinWatch, nowSlot: number): Burst | null {
  const from = nowSlot - WINDOW_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let lastIsBuy = false;
  const buyers = new Set<string>();
  for (const trade of watch.trades) {
    if (trade.slot < from) continue;
    if (firstPrice === 0 && trade.price > 0) firstPrice = trade.price;
    if (trade.price > 0) lastPrice = trade.price;
    lastIsBuy = trade.isBuy;
    if (trade.isBuy) {
      buySol += trade.sol;
      buyers.add(trade.user);
    } else {
      sellSol += trade.sol;
    }
  }
  if (firstPrice === 0 || lastPrice === 0) return null;
  return { buySol, sellSol, buyers, gain: lastPrice / firstPrice - 1, lastIsBuy };
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const pending of state.pending.values()) mints.add(pending.order.mint);
  return mints;
}

function exitOrders(state: BotState, batch: Batch, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const ride = rides.get(mint);
    const watch = watches.get(mint);
    const curve = state.curves.get(mint);
    if (!ride || !watch || !curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price > ride.peakPrice) ride.peakPrice = price;
    if (pending.has(mint)) continue;
    const change = ride.entryPrice > 0 ? price / ride.entryPrice - 1 : 0;
    const peakChange = ride.entryPrice > 0 ? ride.peakPrice / ride.entryPrice - 1 : 0;
    const heldSlots = batch.slot - ride.entrySlot;
    const quietSlots = batch.slot - watch.lastTradeSlot;
    const takeProfit = change >= TAKE_PROFIT;
    const trailing = peakChange >= TRAIL_ARM && price <= ride.peakPrice * (1 - TRAIL_GIVEBACK);
    const stopped = change <= STOP_LOSS;
    const stale = heldSlots >= MAX_HOLD_SLOTS;
    const dead = quietSlots >= DEAD_SLOTS && heldSlots >= 120;
    if (takeProfit || trailing || stopped || stale || dead) {
      ride.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  // A ride whose position vanished (sold, completed, flattened) starts its
  // re-entry cooldown and frees the slot for a fresh coin.
  for (const [mint, ride] of rides) {
    if (!state.positions.has(mint) && !pending.has(mint)) {
      const watch = watchFor(mint);
      watch.cooldownUntil = batch.slot + REENTRY_COOLDOWN_SLOTS;
      rides.delete(mint);
      void ride;
    }
  }
  return orders;
}

function scaleInOrders(state: BotState, batch: Batch, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, ride] of rides) {
    if (ride.selling || ride.buys >= SCALE_IN_MAX_BUYS) continue;
    if (batch.slot - ride.lastBuySlot < SCALE_IN_GAP_SLOTS) continue;
    if (pending.has(mint)) continue;
    const holding = state.positions.get(mint);
    const watch = watches.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !watch || !curve || curve.complete) continue;
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    if (costSol >= SCALE_IN_MAX_COST_SOL) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (ride.entryPrice <= 0 || price / ride.entryPrice - 1 < SCALE_IN_MIN_GAIN) continue;
    const burst = burstOf(watch, batch.slot);
    if (!burst || !burst.lastIsBuy || burst.gain < MIN_WINDOW_GAIN) continue;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    const ticket = Math.min(
      TICKET_SOL,
      realSol * RESERVE_FRACTION,
      SCALE_IN_MAX_COST_SOL - costSol,
    );
    if (ticket < MIN_TICKET_SOL) continue;
    const spend = BigInt(Math.floor(ticket * LAMPORTS));
    if (spend <= 0n || spend > state.freeCashLamports()) continue;
    orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    ride.buys += 1;
    ride.lastBuySlot = batch.slot;
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, pending: Set<string>, taken: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxPositions = state.hello.caps.max_open_positions;
  // Rides count too: a buy still in flight will become a position, and
  // opening past the cap only earns a rejected fill.
  let slotsFree = maxPositions - Math.max(state.positions.size, rides.size) - taken;
  if (slotsFree <= 0) return orders;
  const touched = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'TradeEvent') touched.add(event.mint);
  }
  // Rank the touched coins by burst strength so a crowded batch buys the
  // clearest arus first; ties break on the mint string to stay deterministic.
  const candidates: { mint: string; score: number; ticket: number; price: number }[] = [];
  for (const mint of touched) {
    if (slotsFree <= 0) break;
    if (state.positions.has(mint) || pending.has(mint) || rides.has(mint)) continue;
    const watch = watches.get(mint);
    const curve = state.curves.get(mint);
    if (!watch || !curve || curve.complete) continue;
    if (batch.slot < watch.cooldownUntil) continue;
    if (watch.everTraded) continue; // one ride per coin: the first crossing is the signal
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    const burst = burstOf(watch, batch.slot);
    if (!burst || !burst.lastIsBuy) continue;
    if (burst.buyers.size < MIN_UNIQUE_BUYERS) continue;
    const ratio = burst.buySol / Math.max(burst.sellSol, 0.0001);
    if (ratio < MIN_BUY_SELL_RATIO) continue;
    const elapsed = firstSlot < 0 ? 0 : batch.slot - firstSlot;
    const filler = elapsed >= FILLER_AFTER_SLOTS && distinctTraded.size < FILLER_DISTINCT_TARGET;
    const primary =
      realSol >= MIN_REAL_SOL && realSol <= MAX_REAL_SOL &&
      burst.buySol >= MIN_BUY_SOL &&
      burst.gain >= MIN_WINDOW_GAIN && burst.gain <= MAX_WINDOW_GAIN;
    const filling =
      filler && realSol >= FILLER_MIN_REAL_SOL && realSol <= MAX_REAL_SOL &&
      burst.gain >= FILLER_MIN_GAIN && burst.gain <= MAX_WINDOW_GAIN;
    if (!primary && !filling) continue;
    const ticket = primary
      ? Math.min(TICKET_SOL, realSol * RESERVE_FRACTION)
      : Math.min(FILLER_TICKET_SOL, realSol * RESERVE_FRACTION);
    if (ticket < MIN_TICKET_SOL) continue;
    const score = (primary ? 10 : 0) + burst.gain + burst.buyers.size * 0.05;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    candidates.push({ mint, score, ticket, price });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const candidate of candidates) {
    if (slotsFree <= 0) break;
    const spend = BigInt(Math.floor(candidate.ticket * LAMPORTS));
    if (spend <= 0n || spend > state.freeCashLamports()) continue;
    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: spend,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    rides.set(candidate.mint, {
      entrySlot: batch.slot,
      entryPrice: candidate.price,
      peakPrice: candidate.price,
      selling: false,
      buys: 1,
      lastBuySlot: batch.slot,
    });
    watchFor(candidate.mint).everTraded = true;
    distinctTraded.add(candidate.mint);
    slotsFree -= 1;
  }
  return orders;
}

await runBot({
  onBatch: (state: BotState, batch: Batch) => {
    if (firstSlot < 0) firstSlot = batch.slot;
    for (const event of batch.events) {
      if (event.event === 'TradeEvent') recordTrade(event);
    }
    const pending = pendingMints(state);
    const exits = exitOrders(state, batch, pending);
    const scaleIns = exits.length > 0 ? [] : scaleInOrders(state, batch, pending);
    const entries = entryOrders(state, batch, pending, 0);
    // Exits first: freeing a position matters more than opening a new one,
    // and the reply cap is generous enough for both in one batch.
    return [...exits, ...scaleIns, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
