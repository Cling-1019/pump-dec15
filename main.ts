// Pump.fun 6H paper sprint sniper (Dec 15). Paper only: every order goes to
// the make.fun replay harness, never to a chain or a real wallet.
//
// Dec-15 tuning of the same disciplined family, tightened after the Dec-14
// run: 0.06 SOL stake, real reserve 3–25 SOL, peel half at +18%, the rest
// at +35%, cut at -8%, maximum hold 24 slots, instant bail on any creator
// sell. Entries are decided one slot after creation and require exactly
// one outside buyer plus a modest creator who has not sold.

import { BPS, runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const STAKE = 60_000_000n; // 0.06 SOL
const RESERVE_LO = 3_000_000_000n; // 3 SOL
const RESERVE_HI = 25_000_000_000n; // 25 SOL
const CREATOR_CAP = 2_000_000_000n;
const TAKE_HALF_BPS = 1800n;
const TAKE_ALL_BPS = 3500n;
const STOP_BPS = -800n;
const HOLD_LIMIT = 24;
const FEE_ALLOWANCE_BPS = 125n;

interface Launch {
  creator: string;
  bornSlot: number;
  outsiders: Set<string>;
  creatorSpent: bigint;
  creatorDumped: boolean;
  judged: boolean;
}

interface Held {
  sinceSlot: number;
  halfTaken: boolean;
  dumpAlarm: boolean;
}

const launches = new Map<string, Launch>();
const held = new Map<string, Held>();

function liquidationValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0n;
  const raw =
    (tokens * curve.virtual_quote_reserves) /
    (curve.virtual_token_reserves + tokens);
  return (raw * (BPS - FEE_ALLOWANCE_BPS)) / BPS;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      launches.set(e.mint, {
        creator: e.creator,
        bornSlot: e.slot,
        outsiders: new Set(),
        creatorSpent: 0n,
        creatorDumped: false,
        judged: false,
      });
    } else if (e.event === "TradeEvent") {
      const launch = launches.get(e.mint);
      if (!launch) continue;
      if (e.user === launch.creator) {
        if (e.is_buy) launch.creatorSpent += BigInt(e.sol_amount);
        else {
          launch.creatorDumped = true;
          const h = held.get(e.mint);
          if (h) h.dumpAlarm = true;
        }
      } else if (e.is_buy) {
        launch.outsiders.add(e.user);
      }
    }
  }

  // exits
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) {
      h = { sinceSlot: batch.slot, halfTaken: false, dumpAlarm: false };
      held.set(mint, h);
    }
    if (pos.token_amount === 0n) continue;
    let sellPending = false;
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === "sell") sellPending = true;
    }
    if (sellPending) continue;
    const value = liquidationValue(state, mint, pos.token_amount);
    const pnlBps =
      pos.cost_lamports > 0n
        ? ((value - pos.cost_lamports) * BPS) / pos.cost_lamports
        : 0n;
    const stale = batch.slot - h.sinceSlot >= HOLD_LIMIT;
    let amount = 0n;
    if (h.dumpAlarm || stale || pnlBps <= STOP_BPS || pnlBps >= TAKE_ALL_BPS) {
      amount = pos.token_amount;
    } else if (!h.halfTaken && pnlBps >= TAKE_HALF_BPS) {
      amount = pos.token_amount / 2n;
      h.halfTaken = true;
    }
    if (amount > 0n) {
      orders.push({ side: "sell", mint, token_amount: amount, max_slippage_bps: 2000 });
    }
  }

  for (const mint of [...held.keys()]) {
    if (state.positions.has(mint)) continue;
    let buyPending = false;
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === "buy") buyPending = true;
    }
    if (!buyPending) held.delete(mint);
  }

  // entries, judged one slot after birth
  for (const [mint, launch] of launches) {
    if (launch.judged || batch.slot !== launch.bornSlot + 1) continue;
    launch.judged = true;
    if (launch.outsiders.size !== 1 || launch.creatorDumped) continue;
    if (launch.creatorSpent === 0n || launch.creatorSpent > CREATOR_CAP) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (curve.real_quote_reserves < RESERVE_LO) continue;
    if (curve.real_quote_reserves > RESERVE_HI) continue;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
    let size = STAKE;
    const cap = state.maxBuyLamports(mint);
    if (size > cap) size = cap;
    const affordable = state.freeCashLamports() - state.txFeeLamports();
    if (size > affordable) size = affordable;
    if (size < STAKE / 3n) continue;
    held.set(mint, { sinceSlot: batch.slot, halfTaken: false, dumpAlarm: false });
    orders.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: 1500 });
  }

  for (const [mint, launch] of launches) {
    if (batch.slot - launch.bornSlot > 48 && !held.has(mint)) launches.delete(mint);
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
