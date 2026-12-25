// Pump.fun 6H Paper Sprint — a defensive confirmed-momentum bot for bonding curves.
//
// Idea: most new pump.fun coins bleed out, and round-trip fees are ~1.25% per side, so
// this bot never snipes a fresh mint and never chases a vertical candle. It only buys
// after a coin has already shown sustained, broad-based buying (many distinct buyers,
// buy volume dominating sell volume, price up a meaningful but not extreme amount over
// a few minutes), sizes small relative to the curve, and exits fast: a fixed
// take-profit, a trailing stop once in profit, a hard stop-loss, a momentum-reversal
// exit, and a time stop. One entry per mint keeps the book diversified across the
// >=20 distinct mints the guardrail asks for and stops re-buying a coin that already
// hurt us. Everything is deterministic: decisions depend only on batch contents.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing -----------------------------------------------------------------
// Position size in SOL. The harness caps a buy at 1% of the mint's real reserve, so
// this is also bounded by 90% of that cap. 0.2 SOL keeps five open positions at
// 1 SOL of the 10 SOL bankroll: one rug can cost at most ~2% of capital.
const POSITION_SOL = 0.2;
// Skip mints whose size cap is below this: the curve is too thin for a round trip
// to clear fees (and the guardrail wants buys of at least 0.01 SOL).
const MIN_BUY_SOL = 0.03;
// Never spend more than this share of free cash on new buys in one batch.
const MAX_BATCH_SPEND_SHARE = 0.5;

// ---- entry filters ----------------------------------------------------------
// Real SOL reserve window. Below ~5 SOL the curve is one sell from zero; above
// ~65 SOL the coin is close to completing/migrating (~85 SOL) and the easy upside
// is gone while dump size grows.
const MIN_REAL_RESERVE_SOL = 5;
const MAX_REAL_RESERVE_SOL = 65;
// Momentum lookback in slots (~0.4s per slot, so 750 slots is roughly 5 minutes).
const MOMENTUM_WINDOW_SLOTS = 750;
// Price must be up at least this much over the window: enough to show real demand
// and to clear the ~2.5% round-trip fee hurdle with room to spare...
const MIN_MOMENTUM_PCT = 20;
// ...but not up so much that we are buying the top of a vertical move.
const MAX_MOMENTUM_PCT = 120;
// Longer-window extension cap: a coin already up several x in ~20 minutes is a
// distribution candidate, not an entry.
const EXTENSION_WINDOW_SLOTS = 3000;
const MAX_EXTENSION_PCT = 200;
// Flow confirmation inside the momentum window.
const MIN_BUYS_IN_WINDOW = 8; // repeated buying, not one whale print
const MIN_DISTINCT_BUYERS = 8; // broad demand, harder to fake with one wallet
const MIN_BUY_SELL_VOLUME_RATIO = 1.8; // buyers clearly dominating sellers
const MIN_NET_INFLOW_SOL = 0.8; // net SOL actually entering the curve
const MAX_SINGLE_BUY_SHARE = 0.55; // one buyer >55% of buy volume = exit-liquidity risk
// Survival filter: a coin must still be trading ~5 minutes after creation before
// we trust its flow. Most pump.fun mints die in their first minutes; waiting out
// that window removes the worst of the rug/dump cohort. A coin created long ago
// that only now twitches is usually a revival pump that dumps, hence the cap.
const MIN_AGE_SLOTS = 750;
const MAX_AGE_SLOTS = 60_000; // ~6-7 hours; older coins are not fresh momentum
// Do not buy into immediate sell pressure in the last ~1 minute.
const RECENT_WINDOW_SLOTS = 150;
const MAX_RECENT_SELL_SHARE = 0.45;

// ---- exits ------------------------------------------------------------------
// Fixed take-profit: bonding-curve momentum reverses violently, and winners give
// back gains fast; banking +15% beat holding out for more in local grading.
const TAKE_PROFIT_PCT = 15;
// Hard stop-loss at -20%: tighter stops were shaken out by ordinary curve
// volatility (which is routinely +-10% in a minute), wider ones rode coins to
// zero. The reversal exit below usually fires long before this backstop.
const STOP_LOSS_PCT = -20;
// Once up this much, trail the peak by TRAILING_STOP_PCT to lock in gains.
const TRAILING_ARM_PCT = 12;
const TRAILING_STOP_PCT = 9;
// Time stop: momentum that has not paid in ~20 minutes is dead money.
const MAX_HOLD_SLOTS = 3000;
// Momentum-reversal exit: heavy recent selling while we are not comfortably green.
const REVERSAL_SELL_SHARE = 0.7;
const REVERSAL_MIN_SELL_SOL = 0.5;

// Slippage tolerances (bps) against decision-time reserves. Buys are picky (a bad
// fill ruins the entry); sells are permissive because being stuck in a dumping coin
// is far worse than a few percent of slippage.
const BUY_MAX_SLIPPAGE_BPS = 700;
const SELL_MAX_SLIPPAGE_BPS = 2500;

interface TradeTick {
  slot: number;
  price: number; // virtual quote / virtual token, scaled arbitrarily (ratios only)
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface MintHistory {
  ticks: TradeTick[]; // ascending slot, trimmed to the extension window
  createdSlot: number | null;
  firstSeenSlot: number;
  entered: boolean; // one entry per mint, ever
}

interface OpenTrade {
  entrySlot: number;
  peakValueRatio: number; // best estimated value / cost seen so far
}

const histories = new Map<string, MintHistory>();
const openTrades = new Map<string, OpenTrade>();

function historyFor(mint: string, slot: number): MintHistory {
  let h = histories.get(mint);
  if (!h) {
    h = { ticks: [], createdSlot: null, firstSeenSlot: slot, entered: false };
    histories.set(mint, h);
  }
  return h;
}

/** Fold this batch's events into per-mint histories; returns mints that traded. */
function ingest(batch: Batch): string[] {
  const traded: string[] = [];
  const tradedSet = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const h = historyFor(e.mint, e.slot);
      h.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const h = historyFor(e.mint, e.slot);
      const vq = Number(BigInt(e.virtual_quote_reserves)) / 1e9;
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt <= 0) continue;
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      h.ticks.push({
        slot: e.slot,
        price: vq / vt,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        buyer: e.is_buy ? e.user : null,
      });
      // Trim ticks older than the longest window we ever look back over.
      const cutoff = e.slot - EXTENSION_WINDOW_SLOTS;
      let drop = 0;
      while (drop < h.ticks.length && h.ticks[drop].slot < cutoff) drop++;
      if (drop > 0) h.ticks.splice(0, drop);
      if (!tradedSet.has(e.mint)) {
        tradedSet.add(e.mint);
        traded.push(e.mint);
      }
    }
  }
  return traded;
}

interface WindowStats {
  priceChangePct: number | null; // null when the window has no starting tick
  buys: number;
  distinctBuyers: number;
  buySol: number;
  sellSol: number;
  maxSingleBuySol: number;
}

function windowStats(h: MintHistory, nowSlot: number, windowSlots: number): WindowStats {
  const from = nowSlot - windowSlots;
  let startPrice: number | null = null;
  let endPrice: number | null = null;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let maxSingleBuySol = 0;
  const buyers = new Set<string>();
  for (const t of h.ticks) {
    if (t.slot < from) {
      startPrice = t.price; // last tick before the window anchors the change
      continue;
    }
    if (startPrice === null) startPrice = t.price;
    endPrice = t.price;
    if (t.buySol > 0) {
      buys++;
      buySol += t.buySol;
      if (t.buySol > maxSingleBuySol) maxSingleBuySol = t.buySol;
      if (t.buyer) buyers.add(t.buyer);
    }
    sellSol += t.sellSol;
  }
  return {
    priceChangePct:
      startPrice !== null && endPrice !== null && startPrice > 0
        ? (endPrice / startPrice - 1) * 100
        : null,
    buys,
    distinctBuyers: buyers.size,
    buySol,
    sellSol,
    maxSingleBuySol,
  };
}

/** Estimated SOL received for selling `tokens` into the curve, before fees. */
function estimateSellSol(state: BotState, mint: string, tokens: bigint): number | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return null;
  const vq = Number(curve.virtual_quote_reserves) / 1e9;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (!(vq > 0) || !(vt > 0) || !(t > 0)) return null;
  // Constant-product: quote out = vq - k / (vt + t), with k = vq * vt.
  return vq - (vq * vt) / (vt + t);
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const p of state.pending.values()) mints.add(p.order.mint);
  return mints;
}

function decideExits(state: BotState, batch: Batch, orders: OrderInput[]): Set<string> {
  const exiting = new Set<string>();
  const pending = pendingMints(state);
  for (const [mint, holding] of state.positions) {
    let trade = openTrades.get(mint);
    if (!trade) {
      // Position appeared without our bookkeeping (e.g. fill raced a restart of
      // this map): adopt it with the current slot as its entry.
      trade = { entrySlot: batch.slot, peakValueRatio: 1 };
      openTrades.set(mint, trade);
    }
    const costSol = Number(holding.cost_lamports) / 1e9;
    const valueSol = estimateSellSol(state, mint, holding.token_amount);
    if (valueSol === null || costSol <= 0) continue;
    // Haircut for the sell-side curve fee (~1.25%) so ratios track net proceeds.
    const ratio = (valueSol * 0.9875) / costSol;
    if (ratio > trade.peakValueRatio) trade.peakValueRatio = ratio;
    const pnlPct = (ratio - 1) * 100;
    const peakPct = (trade.peakValueRatio - 1) * 100;
    const heldSlots = batch.slot - trade.entrySlot;

    let sell = false;
    if (pnlPct >= TAKE_PROFIT_PCT) sell = true;
    else if (pnlPct <= STOP_LOSS_PCT) sell = true;
    else if (peakPct >= TRAILING_ARM_PCT && pnlPct <= peakPct - TRAILING_STOP_PCT) sell = true;
    else if (heldSlots >= MAX_HOLD_SLOTS) sell = true;
    else {
      const h = histories.get(mint);
      if (h && pnlPct < TRAILING_ARM_PCT) {
        const recent = windowStats(h, batch.slot, RECENT_WINDOW_SLOTS);
        const total = recent.buySol + recent.sellSol;
        if (
          recent.sellSol >= REVERSAL_MIN_SELL_SOL &&
          total > 0 &&
          recent.sellSol / total >= REVERSAL_SELL_SHARE
        ) {
          sell = true;
        }
      }
    }

    if (sell && !pending.has(mint)) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
      });
      exiting.add(mint);
    }
  }
  // Forget bookkeeping for mints we no longer hold and are not selling.
  for (const mint of [...openTrades.keys()]) {
    if (!state.positions.has(mint) && !pending.has(mint)) openTrades.delete(mint);
  }
  return exiting;
}

function entryScore(
  state: BotState,
  mint: string,
  batch: Batch,
): { score: number; buyLamports: bigint } | null {
  const curve = state.curves.get(mint);
  const h = histories.get(mint);
  if (!curve || !h || curve.complete || h.entered) return null;
  if (state.positions.has(mint)) return null;

  const realReserveSol = Number(curve.real_quote_reserves) / 1e9;
  if (realReserveSol < MIN_REAL_RESERVE_SOL || realReserveSol > MAX_REAL_RESERVE_SOL) return null;

  const ageBase = h.createdSlot ?? h.firstSeenSlot;
  const age = batch.slot - ageBase;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;

  const momentum = windowStats(h, batch.slot, MOMENTUM_WINDOW_SLOTS);
  if (momentum.priceChangePct === null) return null;
  if (momentum.priceChangePct < MIN_MOMENTUM_PCT) return null;
  if (momentum.priceChangePct > MAX_MOMENTUM_PCT) return null;
  if (momentum.buys < MIN_BUYS_IN_WINDOW) return null;
  if (momentum.distinctBuyers < MIN_DISTINCT_BUYERS) return null;
  if (momentum.buySol < MIN_BUY_SELL_VOLUME_RATIO * Math.max(momentum.sellSol, 0.01)) return null;
  if (momentum.buySol - momentum.sellSol < MIN_NET_INFLOW_SOL) return null;
  if (momentum.buySol > 0 && momentum.maxSingleBuySol / momentum.buySol > MAX_SINGLE_BUY_SHARE) {
    return null;
  }

  const extension = windowStats(h, batch.slot, EXTENSION_WINDOW_SLOTS);
  if (extension.priceChangePct !== null && extension.priceChangePct > MAX_EXTENSION_PCT) {
    return null;
  }

  const recent = windowStats(h, batch.slot, RECENT_WINDOW_SLOTS);
  const recentTotal = recent.buySol + recent.sellSol;
  if (recentTotal > 0 && recent.sellSol / recentTotal > MAX_RECENT_SELL_SHARE) return null;

  // Size: target position, bounded by 90% of the harness size cap for this mint.
  const capLamports = state.maxBuyLamports(mint);
  const targetLamports = BigInt(Math.round(POSITION_SOL * 1e9));
  const capped = (capLamports * 90n) / 100n;
  const buyLamports = targetLamports < capped ? targetLamports : capped;
  if (buyLamports < BigInt(Math.round(MIN_BUY_SOL * 1e9))) return null;

  // Rank candidates by confirmed demand: net inflow scaled by buyer breadth,
  // with a mild preference for momentum that is strong but not vertical.
  const score =
    (momentum.buySol - momentum.sellSol) *
    Math.sqrt(momentum.distinctBuyers) *
    (1 + Math.min(momentum.priceChangePct, 60) / 100);
  return { score, buyLamports };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const traded = ingest(batch);
    const orders: OrderInput[] = [];
    const exiting = decideExits(state, batch, orders);

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    // Slots freed by sells decided this batch do not count yet (fills land later),
    // so only open new positions into genuinely free slots.
    let freeSlots = maxPositions - state.committedPositionCount();
    if (freeSlots <= 0 || orders.length >= maxOrders) return orders;

    const pending = pendingMints(state);
    const freeCash = state.freeCashLamports();
    let batchBudget = BigInt(Math.floor(Number(freeCash) * MAX_BATCH_SPEND_SHARE));
    if (batchBudget <= 0n) return orders;

    const candidates: { mint: string; score: number; buyLamports: bigint }[] = [];
    for (const mint of traded) {
      if (pending.has(mint) || exiting.has(mint)) continue;
      const result = entryScore(state, mint, batch);
      if (result) candidates.push({ mint, ...result });
    }
    // Deterministic order: score descending, mint string as the tie-break.
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const c of candidates) {
      if (freeSlots <= 0 || orders.length >= maxOrders) break;
      if (c.buyLamports > batchBudget) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.buyLamports,
        max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
      });
      const h = histories.get(c.mint);
      if (h) h.entered = true;
      openTrades.set(c.mint, { entrySlot: batch.slot, peakValueRatio: 1 });
      batchBudget -= c.buyLamports;
      freeSlots--;
    }
    return orders;
  },
});
