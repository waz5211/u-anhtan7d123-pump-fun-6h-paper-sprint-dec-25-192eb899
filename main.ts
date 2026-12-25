// Steady Lantern: a capital-preserving momentum-continuation scalper for
// pump.fun bonding curves.
//
// Most fresh pump.fun coins bleed, and round-trip fees (~1.25% each side plus a
// fixed tx fee) punish churn, so this bot trades rarely and small. It only buys
// a coin showing proven, still-accelerating demand: a meaningful real SOL
// reserve, a strong price gain over the last ~200 slots that is still rising
// over the last ~50, buy-side dominance of recent flow, and several distinct
// recent buyers. Stake is capped both absolutely and as a small fraction of
// the coin's real reserve, limiting its own price impact. Exits are mechanical:
// take-profit, trailing stop after a good run, hard stop-loss, time stop,
// inactivity stop, and an early exit when sell flow takes over. One shot per
// coin; stake halves, then entries stop, if equity falls. Late in the window
// the filters loosen if needed to meet the 20-coin round-trip guardrail.
//
// Protocol: agent-fun/replay/v2, newline-delimited JSON on stdin/stdout,
// implemented directly here so the whole entry is this one file.

import { createInterface } from 'node:readline';

const SOL = 1_000_000_000;

// ---- strategy parameters -------------------------------------------------
const P = {
  stakeMaxLamports: 0.12 * SOL, // per-position stake ceiling
  stakeMinLamports: 0.03 * SOL, // below this the fixed tx fee eats the edge
  reserveMinSol: 15, // real SOL reserve window for entries
  reserveMaxSol: 90,
  minTrades: 12, // trades seen on the coin before entry
  minDistinctBuyers: 6, // distinct buyers among recent trades
  maxAgeSlots: 9000, // only young coins (~30 min at 400ms slots)
  momentumMin: 0.65, // price gain vs ~200 slots ago, lower bound
  momentumMax: 1.6, // ...and upper bound (avoid buying the blow-off top)
  peakFloor: 0.8, // price must be at least this fraction of its recent peak
  buyShareMin: 0.8, // buy share of recent SOL flow
  freshSlots: 30, // last trade must be this recent
  takeProfit: 1.3, // sell everything at this multiple of cost
  trailArm: 1.2, // trailing stop arms above this multiple
  trailGiveback: 0.85, // sell if value falls to this fraction of peak multiple
  stopLoss: 0.88, // hard stop at this multiple of cost
  maxHoldSlots: 600, // time stop (~12 min)
  idleSlots: 300, // sell if the coin stops trading (~3 min)
  flowFlipSellShare: 0.7, // recent sell-flow share that triggers an early exit
  stakeReserveFrac: 0.0045, // stake also capped at this fraction of real reserve (limits own price impact)
  minTriggerBuySol: 0, // last trade must be a buy of at least this many SOL (0 = off)
  mom50Min: 0.15, // minimum price gain vs ~50 slots ago (-10 = off)
  buySlippageBps: 10000, // wide: a tight cap rejects exactly the buys whose price kept rising
  sellSlippageBps: 1500,
  equityStop: 0.88, // stop opening positions below this fraction of start equity
  equityHalf: 0.95, // halve stake below this fraction
};

interface TradeTick {
  slot: number;
  price: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  firstSlot: number;
  createdSlot: number | null;
  vq: number; // virtual quote reserves (lamports, as float; precision is ample)
  vt: number; // virtual token reserves
  realQuote: number;
  price: number;
  peakPrice: number;
  trades: number;
  lastTradeSlot: number;
  complete: boolean;
  ticks: TradeTick[];
}

interface Holding {
  tokens: bigint;
  cost: number;
  entrySlot: number;
  peakMultiple: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, { side: string; mint: string }>();
const tried = new Set<string>();
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105_000;
let cash = 10 * SOL;
let startEquity = 10 * SOL;
let orderSeq = 0;
let nowSlot = 0;
let firstSlot = -1;
let roundTrips = 0; // filled sells of coins we bought (guardrail needs 20 coins)

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, createdSlot: null, vq: 0, vt: 0, realQuote: 0,
      price: 0, peakPrice: 0, trades: 0, lastTradeSlot: slot, complete: false, ticks: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, vq: string, vt: string, realQuote: string): void {
  c.vq = Number(vq);
  c.vt = Number(vt);
  c.realQuote = Number(realQuote);
  if (c.vt > 0) {
    c.price = c.vq / c.vt;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
  }
}

/** Estimated SOL received for selling the whole holding now, fees included. */
function estProceeds(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (c.vt <= 0 || t <= 0) return 0;
  const gross = (c.vq * t) / (c.vt + t); // constant-product payout
  return gross * 0.9875 - txFee; // curve fees + tx fee
}

function equity(): number {
  let eq = cash;
  for (const [mint, h] of holdings) {
    const c = coins.get(mint);
    if (c) eq += Math.max(0, estProceeds(c, h.tokens));
  }
  return eq;
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function pendingSide(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

function recentStats(c: Coin, n: number): { buyShare: number; distinctBuyers: number; netSol: number } {
  const ticks = c.ticks.slice(-n);
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const t of ticks) {
    if (t.isBuy) {
      buy += t.sol;
      buyers.add(t.user);
    } else {
      sell += t.sol;
    }
  }
  const total = buy + sell;
  return { buyShare: total > 0 ? buy / total : 0, distinctBuyers: buyers.size, netSol: buy - sell };
}

/** Price roughly `slotsAgo` before now, from the tick ring; null if history is short. */
function priceAgo(c: Coin, slotsAgo: number): number | null {
  const target = nowSlot - slotsAgo;
  let best: TradeTick | null = null;
  for (const t of c.ticks) {
    if (t.slot <= target) best = t;
    else break;
  }
  return best ? best.price : null;
}

function entrySignal(c: Coin): boolean {
  // Guardrail fallback: late in the window, if too few round trips are done,
  // loosen the filters so the 20-coin minimum is still met.
  const late = firstSlot >= 0 && nowSlot - firstSlot > 300_000 && roundTrips < 22;
  const momMin = late ? 0.35 : P.momentumMin;
  const buyShareMin = late ? 0.65 : P.buyShareMin;
  const reserveMin = late ? 8 : P.reserveMinSol;
  if (c.complete || c.price <= 0) return false;
  if (holdings.has(c.mint) || tried.has(c.mint) || pendingSide(c.mint, 'buy')) return false;
  const age = nowSlot - (c.createdSlot ?? c.firstSlot);
  if (age < 15 || age > P.maxAgeSlots) return false;
  if (nowSlot - c.lastTradeSlot > P.freshSlots) return false;
  if (c.trades < P.minTrades) return false;
  const reserveSol = c.realQuote / SOL;
  if (reserveSol < reserveMin || reserveSol > P.reserveMaxSol) return false;
  if (c.peakPrice > 0 && c.price < P.peakFloor * c.peakPrice) return false;
  const flow = recentStats(c, 25);
  if (flow.buyShare < buyShareMin || flow.netSol <= 0) return false;
  if (recentStats(c, 40).distinctBuyers < P.minDistinctBuyers) return false;
  if (P.minTriggerBuySol > 0) {
    const last = c.ticks[c.ticks.length - 1];
    if (!last || !last.isBuy || last.sol < P.minTriggerBuySol * SOL) return false;
  }
  if (P.mom50Min > -10) {
    const past50 = priceAgo(c, 50);
    if (!past50 || past50 <= 0 || c.price / past50 - 1 < P.mom50Min) return false;
  }
  const past = priceAgo(c, 200);
  if (!past || past <= 0) return false;
  const momentum = c.price / past - 1;
  if (momentum < momMin || momentum > P.momentumMax) return false;
  return true;
}

function exitSignal(c: Coin, h: Holding): boolean {
  if (c.complete) return false; // harness closes completed curves itself
  const multiple = h.cost > 0 ? estProceeds(c, h.tokens) / h.cost : 0;
  if (multiple > h.peakMultiple) h.peakMultiple = multiple;
  if (multiple >= P.takeProfit) return true;
  if (multiple <= P.stopLoss) return true;
  if (h.peakMultiple >= P.trailArm && multiple <= h.peakMultiple * P.trailGiveback) return true;
  if (nowSlot - h.entrySlot > P.maxHoldSlots) return true;
  if (nowSlot - c.lastTradeSlot > P.idleSlots) return true;
  if (multiple < 1.05) {
    const flow = recentStats(c, 15);
    if (flow.buyShare <= 1 - P.flowFlipSellShare && c.ticks.length >= 15) return true;
  }
  return false;
}

function decide(batch: any): any[] {
  const orders: any[] = [];
  const maxOrders = caps.max_orders_per_batch;

  // Exits first: freeing a slot matters more than opening a new position.
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrders) break;
    if (pendingSide(mint, 'sell')) continue;
    const c = coins.get(mint);
    if (!c) continue;
    if (exitSignal(c, h)) {
      const id = `o${++orderSeq}`;
      pending.set(id, { side: 'sell', mint });
      orders.push({
        side: 'sell', client_id: id, mint,
        token_amount: h.tokens.toString(), max_slippage_bps: P.sellSlippageBps,
      });
    }
  }

  // Entries, in the order coins traded in this batch (freshest signal first
  // is not knowable; chain order is the honest tie-break).
  const eq = equity();
  if (eq >= P.equityStop * startEquity) {
    const stakeCap = eq < P.equityHalf * startEquity ? P.stakeMaxLamports / 2 : P.stakeMaxLamports;
    let free = cash;
    for (const p of pending.values()) free -= txFee;
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (orders.length >= maxOrders) break;
      if (committedCount() >= caps.max_open_positions) break;
      const mint: string = e.mint;
      if (seen.has(mint)) continue;
      seen.add(mint);
      const c = coins.get(mint);
      if (!c || !entrySignal(c)) continue;
      const sizeCap = Math.floor((c.realQuote * caps.max_order_bps_of_real_reserve) / 10_000);
      const stake = Math.min(stakeCap, sizeCap, Math.floor(c.realQuote * P.stakeReserveFrac));
      if (stake < P.stakeMinLamports) continue;
      if (free < stake + txFee) continue;
      const id = `o${++orderSeq}`;
      pending.set(id, { side: 'buy', mint });
      tried.add(mint);
      free -= stake + txFee;
      orders.push({
        side: 'buy', client_id: id, mint,
        quote_lamports: String(Math.floor(stake)), max_slippage_bps: P.buySlippageBps,
      });
    }
  }
  return orders;
}

function applyBatch(batch: any): void {
  nowSlot = batch.slot;
  if (firstSlot < 0) firstSlot = batch.slot;
  for (const f of batch.fills) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.side === 'sell' && f.status === 'filled') roundTrips += 1;
    if (f.side === 'buy' && f.status === 'filled' && p) {
      holdings.set(f.mint, {
        tokens: BigInt(f.token_amount),
        cost: Number(f.quote_lamports),
        entrySlot: f.slot,
        peakMultiple: 1,
      });
    }
  }
  cash = Number(batch.account.cash_lamports);
  // Reconcile holdings with the account (harness closes, partial effects).
  const inAccount = new Set<string>();
  for (const pos of batch.account.positions) {
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    inAccount.add(pos.mint);
    const h = holdings.get(pos.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = Number(pos.cost_lamports);
    } else if (!pendingSide(pos.mint, 'buy')) {
      holdings.set(pos.mint, {
        tokens, cost: Number(pos.cost_lamports), entrySlot: nowSlot, peakMultiple: 1,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!inAccount.has(mint) && !pendingSide(mint, 'buy')) holdings.delete(mint);
  }
  for (const m of batch.marks) {
    const c = coinFor(m.mint, m.slot);
    setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }
  for (const e of batch.events) {
    const c = coinFor(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.firstSlot = e.slot;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
    } else if (e.event === 'TradeEvent') {
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.ticks.push({
        slot: e.slot, price: c.price, sol: Number(e.sol_amount),
        isBuy: e.is_buy, user: e.user,
      });
      if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  // Bound memory: drop stale coins we neither hold nor can still enter.
  if (coins.size > 6000) {
    for (const [mint, c] of coins) {
      if (coins.size <= 4000) break;
      if (holdings.has(mint)) continue;
      if (nowSlot - c.lastTradeSlot > P.maxAgeSlots) coins.delete(mint);
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    caps = msg.caps;
    txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
    cash = Number(msg.capital.lamports);
    startEquity = cash;
  } else if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
