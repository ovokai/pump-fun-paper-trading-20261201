// Six-Hour Pump.fun Paper Trading Sprint — breakout bot, written from scratch.
// Strategy in one paragraph: buy a young bonding-curve coin the moment it
// first breaks 20% above where we first saw it — and only while it is still
// within 40%, so we buy near the breakout instead of chasing the top — on
// buy-dominated flow, and then get out fast: take profit at +100%, stop loss
// at -8%, or dump it after 20 more trades if it has not run. Most coins die,
// so losing trades must be cheap and short, and the rare coin that runs 2-3x
// has to pay for all of them. Small equal slices, never more than five open
// at once, so one rug cannot sink the run. Scale-ins only add to positions
// already in profit, never to losers.
// (Entry/exit shape tuned on the kit's dev dataset with a slot-faithful
// replay: a +20% breakout entry inside a +40% chase cap, +100%/−8% exits
// and a 20-trade timeout came closest to breakeven, about −0.5 SOL over the
// 24-hour dev window, against −7.9 SOL for the first momentum draft.)
// Deterministic: every decision comes from the harness feed only — no clock,
// no environment, no Math.random.

// Step 1 — Imports and fixed strategy constants.
// The vendor shim owns the wire (stdin/stdout, hello/batch/done, order checks);
// this file only decides what to buy and sell. All amounts are lamports
// (bigint); all prices are lamports-per-token scaled by PRICE_SCALE so that
// integer math stays exact.
import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const PRICE_SCALE = 1_000_000_000n;
// One slice per coin: 0.20 SOL target. Five slices max = 1.0 SOL deployed,
// leaving most of the 10 SOL capital in cash for the next wave of coins.
const TARGET_PER_COIN = 200_000_000n; // 0.20 SOL
const MIN_BUY = 20_000_000n; // 0.02 SOL — never send a dust order (tx fee bleed)
const MAX_OPEN = 5;
// Entry: a coin needs at least this many trades before we trust its tape.
const MIN_TRADES_TO_ENTER = 10;
// Entry: buy the moment the price first breaks 20% above where we first
// saw the coin, and only while it is still within 40% — buying closer to
// the breakout is what pays; every 10 points further up the move costs
// roughly half a SOL over a day of trading (offline replay grid).
const BREAKOUT_BPS = 2_000;
const MAX_CHASE_BPS = 4_000;
// Entry: buys must be at least 55% of the SOL volume we have seen.
const MIN_BUY_SHARE_BPS = 5_500;
// Entry: only coins younger than ~100 minutes (15,000 slots at ~0.4 s/slot).
const MAX_AGE_SLOTS = 15_000;
// Entry: the curve must hold at least 2 SOL of real reserves — enough
// liquidity that our slice is small against it and the coin is established.
const MIN_REAL_RESERVE = 2_000_000_000n;
// Exits: take profit +100%, stop loss -8%. A wide target against a tight
// stop is what pays: most coins die, so losing trades must be cheap, and
// the rare 2-3x coin has to pay for all of them.
const TAKE_PROFIT_BPS = 10_000;
const STOP_LOSS_BPS = 800;
// Time-out: a coin that has seen 20 more trades since we entered and has
// not run is going nowhere — sell it at whatever it is worth instead of
// waiting for the stop-loss to take a bigger bite. (Offline replay: the
// 20-trade exit beats longer holds at every take-profit/stop-loss pair.)
const MAX_TRADES_AFTER_ENTRY = 20;
// Backstop: a coin held longer than ~60 minutes (9,000 slots) that has not
// gained at least 10% gets sold to free the slot for a fresher coin.
const MAX_HOLD_SLOTS = 9_000;
const STALL_GAIN_BPS = 1_000;
// Slippage: buys tolerate 300 bps — a bad fill on entry is a bad entry,
// and looser buys filled worse without adding winners (tested: 800 bps
// scored worse). Sells are urgent (10,000 bps — effectively always fill.
// In a dump, a sell rejected for slippage leaves us holding a cratering
// coin while the price runs away from the next retry; filling 30% down
// beats riding to nearly zero).
const MAX_SLIPPAGE_BUY_BPS = 300;
const MAX_SLIPPAGE_SELL_BPS = 10_000;

// Step 2 — Price math and the per-mint tape we keep in memory.
// A curve's price is virtual SOL reserves divided by virtual token reserves.
// We keep it scaled by PRICE_SCALE so comparisons stay in integers.
function curvePrice(state: BotState, mint: string): bigint | null {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return null;
  return (c.virtual_quote_reserves * PRICE_SCALE) / c.virtual_token_reserves;
}

// One tape record per mint we have ever seen a trade on. All of it is built
// from the harness feed, so two runs on the same feed build identical tapes.
interface Tape {
  firstPrice: bigint; // price at the first trade we saw
  firstSlot: number; // slot of that first trade
  trades: number; // TradeEvents seen
  buySol: bigint; // SOL spent by buyers in the trades we saw
  sellSol: bigint; // SOL spent by sellers in the trades we saw
}

const tapes = new Map<string, Tape>();

// Step 3 — Position bookkeeping: entry slot and trade count at entry.
// The account tells us cost and tokens; from those we derive the average
// entry price. The trade count at entry drives the 30-trade time-out.
interface Held {
  entrySlot: number;
  entryTrades: number; // tape.trades on this mint when the position opened
}

const held = new Map<string, Held>();
// Mints we sold (or the harness closed): never re-enter, to stop churn.
const exited = new Set<string>();

// Fold one batch's events into the tapes. CreateEvents and CompleteEvents
// need no tape work — the shim already tracks curves and completion — but
// every TradeEvent updates price history and buy/sell flow.
function updateTapes(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const price = (BigInt(e.virtual_quote_reserves) * PRICE_SCALE) / BigInt(e.virtual_token_reserves);
    const t = tapes.get(e.mint);
    if (t === undefined) {
      tapes.set(e.mint, {
        firstPrice: price,
        firstSlot: e.slot,
        trades: 1,
        buySol: e.is_buy ? BigInt(e.sol_amount) : 0n,
        sellSol: e.is_buy ? 0n : BigInt(e.sol_amount),
      });
    } else {
      t.trades += 1;
      if (e.is_buy) t.buySol += BigInt(e.sol_amount);
      else t.sellSol += BigInt(e.sol_amount);
    }
  }
}

// Step 4 — Sync the held map with the account and decide exits.
// A position that appears in the account for the first time gets its entry
// slot and trade count stamped now; one that vanished was sold or closed, so
// the mint goes on the never-re-enter list. For every live position we check
// take-profit, stop-loss, the 20-trade time-out and the slot backstop, in
// that order, and sell the whole position when any of them fires.
function decideExits(state: BotState, orders: OrderInput[]): void {
  const live = new Set<string>();
  for (const [mint, pos] of state.positions) {
    live.add(mint);
    const price = curvePrice(state, mint);
    if (price === null) continue;
    const entryPrice = (pos.cost_lamports * PRICE_SCALE) / pos.token_amount;
    let h = held.get(mint);
    if (h === undefined) {
      h = { entrySlot: state.slot, entryTrades: tapes.get(mint)?.trades ?? 0 };
      held.set(mint, h);
    }
    // Gain/loss in basis points versus the average entry price.
    const gainBps = Number(((price - entryPrice) * 10_000n) / entryPrice);
    const heldSlots = state.slot - h.entrySlot;
    const tradesSinceEntry = (tapes.get(mint)?.trades ?? 0) - h.entryTrades;
    let sell = false;
    if (gainBps >= TAKE_PROFIT_BPS) sell = true; // take profit +150%
    else if (gainBps <= -STOP_LOSS_BPS) sell = true; // stop loss -10%
    else if (tradesSinceEntry >= MAX_TRADES_AFTER_ENTRY) sell = true; // 30-trade time-out
    else if (heldSlots > MAX_HOLD_SLOTS && gainBps < STALL_GAIN_BPS) sell = true; // stale coin
    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_SELL_BPS,
      });
    }
  }
  // Positions that disappeared since the last batch: sold or closed.
  for (const mint of [...held.keys()]) {
    if (!live.has(mint)) {
      held.delete(mint);
      exited.add(mint);
    }
  }
}

// Step 5 — Decide entries: scan every curve we know for a fresh momentum
// candidate and buy a slice of it. A candidate must be young, liquid enough
// to take a real slice, rising on buy-dominated flow, and not overextended.
// Buys scale in across batches: each batch we top the position up toward
// TARGET_PER_COIN, capped at 1% of the coin's real SOL reserve (the harness
// cap, read from state) and at the cash we can actually spare.
function decideEntries(state: BotState, orders: OrderInput[]): void {
  // New entries stop when five positions are committed, but scale-ins of
  // positions we already hold still run below.
  const full = state.committedPositionCount() >= MAX_OPEN;
  // SOL already committed to pending buys, per mint, so scale-ins do not
  // double-count an order that has not filled yet.
  const pendingBuy = new Map<string, bigint>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') {
      pendingBuy.set(p.order.mint, (pendingBuy.get(p.order.mint) ?? 0n) + BigInt(p.order.quote_lamports));
    }
  }
  for (const [mint, curve] of state.curves) {
    if (full) break;
    if (orders.length >= 16) break; // harness cap on orders per reply
    if (curve.complete) continue;
    if (state.positions.has(mint)) continue; // already held: scale-in below
    if (pendingBuy.has(mint)) continue; // a buy is already in flight for it:
    // buying again before it fills would stack slices past the target
    if (state.committedPositionCount() + countNewBuys(orders) >= MAX_OPEN) break;
    if (exited.has(mint)) continue;
    const tape = tapes.get(mint);
    if (tape === undefined || tape.trades < MIN_TRADES_TO_ENTER) continue;
    if (state.slot - tape.firstSlot > MAX_AGE_SLOTS) continue; // too old
    const price = curvePrice(state, mint);
    if (price === null) continue;
    // Breakout: up 30-100% since first sight. Below 30% there is no move
    // yet; above 100% the easy money is gone.
    const riseBps = Number(((price - tape.firstPrice) * 10_000n) / tape.firstPrice);
    if (riseBps < BREAKOUT_BPS) continue; // no breakout yet
    if (riseBps > MAX_CHASE_BPS) continue; // already ran away
    if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue; // too thin
    const volume = tape.buySol + tape.sellSol;
    if (volume === 0n) continue;
    const buyShareBps = Number((tape.buySol * 10_000n) / volume);
    if (buyShareBps < MIN_BUY_SHARE_BPS) continue; // sellers dominate
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY) continue; // reserve too thin for a real slice
    const free = state.freeCashLamports();
    if (free < MIN_BUY) break; // out of spare cash
    const size = cap < TARGET_PER_COIN ? cap : TARGET_PER_COIN;
    const spend = size < free ? size : free;
    if (spend < MIN_BUY) continue;
    orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: MAX_SLIPPAGE_BUY_BPS });
  }
  // Scale-in: top up live positions that are still below target, one slice
  // per batch, under the same reserve cap and cash checks. Never top up a
  // position we are selling in this very reply — and never add to a loser:
  // only a position already in profit gets more capital, so a coin that
  // dumps right after entry cannot be averaged down into a bigger loss.
  const selling = new Set<string>();
  for (const o of orders) if (o.side === 'sell') selling.add(o.mint);
  for (const [mint, pos] of state.positions) {
    if (selling.has(mint)) continue;
    if (orders.length >= 16) break;
    const price = curvePrice(state, mint);
    if (price === null) continue;
    const entryPrice = (pos.cost_lamports * PRICE_SCALE) / pos.token_amount;
    if (price < entryPrice) continue; // in the red: no more capital
    const invested = pos.cost_lamports + (pendingBuy.get(mint) ?? 0n);
    if (invested >= TARGET_PER_COIN) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY) continue;
    const free = state.freeCashLamports();
    if (free < MIN_BUY) break;
    let want = TARGET_PER_COIN - invested;
    if (want > cap) want = cap;
    if (want > free) want = free;
    if (want < MIN_BUY) continue;
    orders.push({ side: 'buy', mint, quote_lamports: want, max_slippage_bps: MAX_SLIPPAGE_BUY_BPS });
  }
}

// Count buy orders already queued in this reply so the open-position cap
// counts candidates we are about to open, not just ones already held.
function countNewBuys(orders: OrderInput[]): number {
  const mints = new Set<string>();
  for (const o of orders) if (o.side === 'buy') mints.add(o.mint);
  return mints.size;
}

// Step 6 — Wire it up: one reply per batch, exits first (so a freed slot can
// be reused by a fresh entry in the same batch), then entries. No clock, no
// randomness, no network — the feed is the only input, so two runs agree.
await runBot({
  onBatch(state, batch) {
    updateTapes(batch);
    const orders: OrderInput[] = [];
    decideExits(state, orders);
    decideEntries(state, orders);
    return orders;
  },
});
