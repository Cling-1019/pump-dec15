// Fresh-launch paper bot for pump.fun replays.
//
// Idea in one breath: most launches die quietly, a few get an early push.
// I only join a push that already exists — creator put in a modest amount,
// at least one stranger bought too, creator has not sold — and I leave fast
// when that story breaks. Everything is decided from the batch in front of
// me: no clock, no dice, no network, so two runs agree exactly.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

// --- knobs (all money in lamports, all moves in basis points) --------------
const TICKET = (LAMPORTS_PER_SOL * 6n) / 100n; // 0.06 SOL per entry
const CREATOR_MIN = LAMPORTS_PER_SOL / 20n; // creator must risk >= 0.05 SOL
const CREATOR_MAX = (LAMPORTS_PER_SOL * 3n) / 2n; // ...but not whale-sized
const FRESH_SLOTS = 4; // entry window after the create event
const HOLD_SLOTS = 24; // hard time stop
const STOP_BPS = -800n; // -8%
const TAKE_ONE_BPS = 1800n; // +18%: bank half
const TAKE_TWO_BPS = 3500n; // +35%: bank the rest
const SLIP_BPS = 600;

interface Launch {
  creator: string;
  bornAt: number;
  creatorSpent: bigint;
  creatorSold: boolean;
  strangers: Set<string>;
  tried: boolean;
}

interface Held {
  sinceSlot: number;
  bankedHalf: boolean;
}

const launches = new Map<string, Launch>();
const held = new Map<string, Held>();

function noteEvents(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === "CreateEvent") {
      if (!launches.has(ev.mint)) {
        launches.set(ev.mint, {
          creator: ev.creator,
          bornAt: ev.slot,
          creatorSpent: 0n,
          creatorSold: false,
          strangers: new Set(),
          tried: false,
        });
      }
    } else if (ev.event === "TradeEvent") {
      const launch = launches.get(ev.mint);
      if (!launch) continue; // a coin we never saw born is not our game
      const amount = BigInt(ev.quote_amount || ev.sol_amount);
      if (ev.user === launch.creator) {
        if (ev.is_buy) launch.creatorSpent += amount;
        else launch.creatorSold = true;
      } else if (ev.is_buy) {
        launch.strangers.add(ev.user);
      }
    }
  }
}

// Rough SOL value of a bag if sold into the curve right now (constant
// product on virtual reserves; fees ignored, the thresholds have slack).
function bagValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0n;
  return (curve.virtual_quote_reserves * tokens) /
    (curve.virtual_token_reserves + tokens);
}

function pendingSide(state: BotState, mint: string, side: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    if (pendingSide(state, mint, "sell")) continue;
    let record = held.get(mint);
    if (!record) {
      record = { sinceSlot: batch.slot, bankedHalf: false };
      held.set(mint, record);
    }
    const launch = launches.get(mint);
    const value = bagValue(state, mint, pos.token_amount);
    const pnlBps = pos.cost_lamports === 0n
      ? 0n
      : ((value - pos.cost_lamports) * 10_000n) / pos.cost_lamports;

    const storyBroke = launch?.creatorSold === true;
    const tooOld = batch.slot - record.sinceSlot >= HOLD_SLOTS;
    if (storyBroke || tooOld || pnlBps <= STOP_BPS || pnlBps >= TAKE_TWO_BPS) {
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIP_BPS,
      });
      held.delete(mint);
    } else if (!record.bankedHalf && pnlBps >= TAKE_ONE_BPS) {
      const half = pos.token_amount / 2n;
      if (half > 0n) {
        orders.push({
          side: "sell",
          mint,
          token_amount: half,
          max_slippage_bps: SLIP_BPS,
        });
        record.bankedHalf = true;
      }
    }
  }
  // Forget bags that are gone (filled sells, completions, flattening).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  return orders;
}

function entries(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  let slotsLeft = state.hello.caps.max_open_positions -
    state.committedPositionCount();
  let cashLeft = state.freeCashLamports();

  // Oldest launch first: Map keeps insertion order, and that order is the
  // same on every replay, which keeps the bot deterministic.
  for (const [mint, launch] of launches) {
    if (slotsLeft <= 0) break;
    if (launch.tried || launch.creatorSold) continue;
    if (batch.slot - launch.bornAt > FRESH_SLOTS) continue;
    if (launch.creatorSpent < CREATOR_MIN) continue;
    if (launch.creatorSpent > CREATOR_MAX) continue;
    if (launch.strangers.size < 1) continue;
    if (state.positions.has(mint) || pendingSide(state, mint, "buy")) continue;

    const cap = state.maxBuyLamports(mint);
    const size = TICKET < cap ? TICKET : cap;
    if (size < TICKET / 2n) continue; // too thin a curve to bother
    if (size + state.txFeeLamports() > cashLeft) continue;

    orders.push({
      side: "buy",
      mint,
      quote_lamports: size,
      max_slippage_bps: SLIP_BPS,
    });
    launch.tried = true;
    slotsLeft -= 1;
    cashLeft -= size + state.txFeeLamports();
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    noteEvents(batch);
    const orders = [...exits(state, batch), ...entries(state, batch)];
    // A long replay births thousands of coins; drop the ones whose entry
    // window has closed and that we do not hold, so the map stays small
    // and entry scans stay cheap. Held coins keep their record: the
    // creator-sell exit still needs it.
    for (const [mint, launch] of launches) {
      const stale = batch.slot - launch.bornAt > FRESH_SLOTS;
      if (stale && !state.positions.has(mint)) launches.delete(mint);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
