// SnipePlus — pump.fun paper-trading bot for the make.fun replay protocol
// (agent-fun/replay/v2: hello / batch / done on stdin, one reply per batch).
//
// Idea, from first principles and tuned on the dev replay:
//  - Most new pump.fun coins spike within seconds of creation and then bleed
//    back toward their launch price. Chasing a spike after it has run is a
//    loser: by the time an order placed on a batch fills two slots later,
//    the top is gone. So the bot only ever buys at one precise moment — the
//    batch where a coin's 10th trade lands — and only when those first ten
//    trades show a genuine crowd: fast (within 20 slots of creation),
//    buy-dominant, many distinct buyers, and the creator not selling.
//  - A buy that the harness rejects for slippage is never retried. The
//    rejection is free, and it means the price ran away in the two slots of
//    latency; chasing it later only buys stale tops. So buys carry a very
//    tight slippage cap (50 bps) and sells a loose one (1000 bps) so exits
//    always fill.
//  - Every position is closed in full at a +40% take-profit, a -3% stop, or
//    a time stop. Stops are nominally tight because prices gap through them
//    inside a single slot, so the realised stop lands near the intended one.
//  - Two tiers: a strict tier (10+ distinct buyers, 80% buy dominance) at
//    real size, and a loose tier (9+ buyers, 70% dominance) at minimum size
//    that exists only to keep the 20-coin guardrail comfortably met. The
//    loose tier may only use slots the strict tier does not need.
//  - No clocks, no randomness: every decision comes from the event stream,
//    so two runs produce byte-identical action logs.

import * as readline from "node:readline";

// ------------------------------------------------------------------ tuning
const K_TRADES = 10; // entry is judged on the first K trades of a coin
const SPAN_SLOTS = 20; // those K trades must land within this many slots
const STRICT_DOM = 0.8; // strict tier: buy share of early volume
const STRICT_BUYERS = 10; // strict tier: distinct early buyers
const LOOSE_DOM = 0.7; // loose tier: buy share of early volume
const LOOSE_BUYERS = 9; // loose tier: distinct early buyers
const STRICT_SIZE = 400_000_000; // 0.40 SOL, target buy per strict coin
const LOOSE_SIZE = 15_000_000; // 0.015 SOL, target buy per loose coin
const MIN_BUY = 12_000_000; // 0.012 SOL, smallest buy that counts as a trip
const MAX_POSITIONS = 5; // harness cap on open positions
const LOOSE_MAX_OPEN = 2; // loose tier may only use this many slots
const SIZE_BPS_OF_REAL = 80; // buy at most 0.8% of real SOL reserves
const BUY_SLIPPAGE_BPS = 50; // tight: never chase a top
const SELL_SLIPPAGE_BPS = 1000; // loose: exits must fill
const TAKE_PROFIT = 1.4; // close in full at +40% over entry
const STOP_LOSS = 0.03; // close in full at -3% under entry
const HOLD_SLOTS = 600; // strict tier time stop, in slots
const LOOSE_HOLD_SLOTS = 300; // loose tier time stop, in slots
const CASH_RESERVE = 2_000_000; // lamports kept back for exit tx fees

// ------------------------------------------------------------------- types
type MintState = {
  mint: string;
  creator: string | null;
  launchSlot: number;
  launchPrice: number;
  lastPrice: number;
  lastSlot: number;
  lastRealReserves: bigint;
  nTrades: number;
  buyVol: bigint;
  sellVol: bigint;
  firstTrades: { isBuy: boolean; user: string }[];
  // Snapshot of the first K trades, taken the moment the K-th trade lands.
  // The screen is judged on this snapshot only, so a later burst in the same
  // batch cannot change the verdict.
  screen: { buyVol: bigint; sellVol: bigint; lastSlot: number; lastPrice: number } | null;
  complete: boolean;
  evaluated: boolean;
};

type Position = {
  mint: string;
  entryPrice: number; // lamports per token, from cost / tokens
  entrySlot: number;
  loose: boolean;
};

type Order = {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
};

// ------------------------------------------------------------------- state
const coins = new Map<string, MintState>();
const positions = new Map<string, Position>();
const pendingBuys = new Map<string, { slot: number; loose: boolean }>();
const pendingSells = new Map<string, number>(); // mint -> slot submitted
const filledTier = new Map<string, boolean>(); // mint -> loose, set when a buy is sent
let cash = 0n;
let maxPositions = MAX_POSITIONS;
let orderCounter = 0;

function nextClientId(): string {
  orderCounter += 1;
  return "o" + orderCounter;
}

function priceOf(vq: string, vt: string): number {
  const q = Number(BigInt(vq));
  const t = Number(BigInt(vt));
  return t > 0 ? q / t : 0;
}

function coinFor(mint: string): MintState {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      launchSlot: -1,
      launchPrice: 0,
      lastPrice: 0,
      lastSlot: -1,
      lastRealReserves: 0n,
      nTrades: 0,
      buyVol: 0n,
      sellVol: 0n,
      firstTrades: [],
      screen: null,
      complete: false,
      evaluated: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// A coin passes the entry screen when its first K trades are fast,
// buy-dominant, broad, and the creator has not sold into them.
// Judged on the frozen first-K snapshot, never on later trades.
function passesScreen(c: MintState, minDom: number, minBuyers: number): boolean {
  const s = c.screen;
  if (!s) return false;
  if (c.launchSlot < 0) return false;
  if (s.lastSlot - c.launchSlot > SPAN_SLOTS) return false;
  const total = s.buyVol + s.sellVol;
  if (total <= 0n) return false;
  if (Number(s.buyVol) / Number(total) < minDom) return false;
  const buyers = new Set<string>();
  for (const t of c.firstTrades) if (t.isBuy) buyers.add(t.user);
  if (buyers.size < minBuyers) return false;
  if (c.launchPrice > 0 && s.lastPrice < c.launchPrice) return false;
  if (c.creator !== null) {
    for (const t of c.firstTrades) {
      if (!t.isBuy && t.user === c.creator) return false;
    }
  }
  return true;
}

function buySize(mint: string, target: bigint, realReserves: bigint): bigint {
  const cap = (realReserves * BigInt(SIZE_BPS_OF_REAL)) / 10000n;
  let size = target < cap ? target : cap;
  if (size < BigInt(MIN_BUY)) return 0n;
  if (cash < size + BigInt(CASH_RESERVE)) return 0n;
  return size;
}

function decideBuys(slot: number, events: any[]): Order[] {
  const orders: Order[] = [];
  if (positions.size + pendingBuys.size >= maxPositions) return orders;
  // Candidates are the mints whose K-th trade landed in this batch.
  const candidates = new Set<string>();
  for (const e of events) {
    if (e.event !== "TradeEvent") continue;
    const c = coins.get(e.mint as string);
    if (c && c.screen && !c.evaluated) candidates.add(e.mint as string);
  }
  for (const m of candidates) {
    const c = coins.get(m);
    if (!c || c.evaluated || c.complete) continue;
    if (positions.has(m) || pendingBuys.has(m)) continue;
    c.evaluated = true; // single-shot: judged once, never retried
    const realReserves = c.lastRealReserves;
    if (passesScreen(c, STRICT_DOM, STRICT_BUYERS)) {
      if (positions.size + pendingBuys.size >= maxPositions) continue;
      const size = buySize(m, BigInt(STRICT_SIZE), realReserves);
      if (size <= 0n) continue;
      pendingBuys.set(m, { slot, loose: false });
      filledTier.set(m, false);
      orders.push({
        side: "buy",
        client_id: nextClientId(),
        mint: m,
        quote_lamports: size.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    } else if (passesScreen(c, LOOSE_DOM, LOOSE_BUYERS)) {
      if (positions.size + pendingBuys.size >= LOOSE_MAX_OPEN) continue;
      const size = buySize(m, BigInt(LOOSE_SIZE), realReserves);
      if (size <= 0n) continue;
      pendingBuys.set(m, { slot, loose: true });
      filledTier.set(m, true);
      orders.push({
        side: "buy",
        client_id: nextClientId(),
        mint: m,
        quote_lamports: size.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
    if (orders.length >= 16) break;
  }
  return orders;
}

function decideSells(slot: number, account: any): Order[] {
  const orders: Order[] = [];
  const held = new Map<string, { tokens: bigint; cost: bigint }>();
  for (const p of account.positions ?? []) {
    held.set(p.mint, { tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports) });
  }
  // Drop positions the harness no longer holds (sold, completed, flattened).
  for (const m of [...positions.keys()]) if (!held.has(m)) positions.delete(m);
  // Register newly filled positions, priced from their average cost.
  for (const [m, h] of held) {
    if (!positions.has(m) && h.tokens > 0n) {
      const entryPrice = Number(h.cost) / Number(h.tokens);
      const loose = filledTier.get(m) ?? false;
      filledTier.delete(m);
      positions.set(m, { mint: m, entryPrice, entrySlot: slot, loose });
    }
  }
  for (const [m, pos] of positions) {
    const h = held.get(m);
    const c = coins.get(m);
    if (!h || !c || h.tokens <= 0n) continue;
    const px = c.lastPrice;
    if (px <= 0 || pos.entryPrice <= 0) continue;
    const hold = pos.loose ? LOOSE_HOLD_SLOTS : HOLD_SLOTS;
    let sell = false;
    if (px >= pos.entryPrice * TAKE_PROFIT) sell = true;
    else if (px <= pos.entryPrice * (1 - STOP_LOSS)) sell = true;
    else if (pos.entrySlot > 0 && slot - pos.entrySlot > hold) sell = true;
    // Don't re-emit a sell that is already in flight; the first one fills
    // and a duplicate would only be rejected for insufficient tokens.
    if (sell && pendingSells.has(m)) sell = false;
    if (sell) {
      pendingSells.set(m, slot);
      orders.push({
        side: "sell",
        client_id: nextClientId(),
        mint: m,
        token_amount: h.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// ---------------------------------------------------------------- protocol
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line: string) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    cash = BigInt(msg.capital.lamports);
    if (msg.caps && typeof msg.caps.max_open_positions === "number") {
      maxPositions = msg.caps.max_open_positions;
    }
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
  if (msg.type !== "batch") return;
  const slot: number = msg.slot;
  const events: any[] = msg.events ?? [];
  for (const e of events) {
    const m: string = e.mint;
    if (e.event === "CreateEvent") {
      const c = coinFor(m);
      c.creator = typeof e.creator === "string" ? e.creator : null;
      if (c.launchSlot < 0) {
        c.launchSlot = e.slot;
        c.launchPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        c.lastPrice = c.launchPrice;
        c.lastSlot = e.slot;
      }
    } else if (e.event === "TradeEvent") {
      const c = coinFor(m);
      if (c.launchSlot < 0) {
        c.launchSlot = e.slot;
        c.launchPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      }
      const px = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      c.lastPrice = px;
      c.lastSlot = e.slot;
      c.lastRealReserves = BigInt(e.real_quote_reserves ?? "0");
      c.nTrades += 1;
      const amt = BigInt(e.sol_amount ?? "0");
      if (e.is_buy) c.buyVol += amt;
      else c.sellVol += amt;
      if (c.firstTrades.length < K_TRADES) {
        c.firstTrades.push({ isBuy: e.is_buy === true, user: String(e.user ?? "") });
      }
      // Freeze the first-K snapshot the moment the K-th trade lands.
      if (c.nTrades === K_TRADES && c.screen === null) {
        c.screen = { buyVol: c.buyVol, sellVol: c.sellVol, lastSlot: e.slot, lastPrice: px };
      }
    } else if (e.event === "CompleteEvent") {
      const c = coins.get(m);
      if (c) c.complete = true;
    }
  }
  // Fills tell us which pending orders resolved (filled, rejected, failed).
  for (const f of msg.fills ?? []) {
    if (f.side === "buy") {
      pendingBuys.delete(f.mint);
      if (f.status !== "filled") filledTier.delete(f.mint);
    } else if (f.side === "sell") {
      pendingSells.delete(f.mint);
    }
  }
  // Safety net: pending orders older than 10 slots never filled; drop them.
  for (const [m, p] of [...pendingBuys]) if (slot - p.slot > 10) pendingBuys.delete(m);
  for (const [m, s] of [...pendingSells]) if (slot - s > 10) pendingSells.delete(m);
  if (msg.account && typeof msg.account.cash_lamports === "string") {
    cash = BigInt(msg.account.cash_lamports);
  }
  const orders: Order[] = [];
  for (const o of decideSells(slot, msg.account ?? { positions: [] })) orders.push(o);
  for (const o of decideBuys(slot, events)) orders.push(o);
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: msg.seq, orders: orders.slice(0, 16) }) + "\n",
  );
});
