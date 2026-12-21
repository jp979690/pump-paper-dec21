// Pump.fun 6H paper sprint, 21 December edition.
//
// Fresh bonding curves are mostly noise; the few that move share
// a shape: several distinct buyers arrive quickly, buys outweigh
// sells, and real SOL actually accumulates in the curve. This
// bot waits for that shape, stakes a fixed 0.05 SOL (comfortably
// over the 0.01 SOL round-trip guardrail), and leaves on rules
// rather than hope: take profit at +55%, stop out at -32%, or
// walk away after a slot budget so capital keeps rotating into
// new candidates. At most five positions, one buy per coin, and
// every decision is a pure function of the batches seen, so the
// two grading runs agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// Revision pass: stake raised from 0.02 to 0.05 SOL so a
// round trip clears fees with room to spare, and the buyer
// count gate added after single-wallet pumps kept qualifying.
const STAKE = LAMPORTS_PER_SOL / 20n;
const MIN_REAL_SOL = LAMPORTS_PER_SOL / 4n;
const MIN_BUYERS = 6;
const MIN_BUYS = 8;
const MAX_AGE_SLOTS = 900;
// Second look: take-profit at +55% rather than +80% — fresh
// curves that stall after a first leg rarely offer a second.
const TAKE_PROFIT = 1.55;
const STOP_LOSS = 0.68;
const HOLD_SLOTS = 2400;
const SLIPPAGE_BPS = 2500;

interface Watch {
  createdSlot: number;
  buyers: Set<string>;
  buys: number;
  sells: number;
  buySol: bigint;
  sellSol: bigint;
  decided: boolean;
}

interface Held {
  entryPrice: number;
  boughtSlot: number;
  selling: boolean;
}

const watching = new Map<string, Watch>();
const held = new Map<string, Held>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        watching.set(e.mint, {
          createdSlot: e.slot, buyers: new Set(), buys: 0, sells: 0,
          buySol: 0n, sellSol: 0n, decided: false,
        });
      } else if (e.event === 'TradeEvent') {
        let w = watching.get(e.mint);
        if (!w) {
          w = { createdSlot: e.slot, buyers: new Set(), buys: 0, sells: 0,
                buySol: 0n, sellSol: 0n, decided: true };
          watching.set(e.mint, w);
        }
        const amount = BigInt(e.sol_amount);
        if (e.is_buy) {
          w.buys += 1;
          w.buyers.add(e.user);
          w.buySol += amount;
        } else {
          w.sells += 1;
          w.sellSol += amount;
        }
      } else if (e.event === 'CompleteEvent') {
        watching.delete(e.mint);
        held.delete(e.mint);
      }
    }

    for (const [mint, pos] of held) {
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount === 0n) {
        if (!state.pending.size) held.delete(mint);
        continue;
      }
      if (pos.selling) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = pos.entryPrice > 0 ? now / pos.entryPrice : 1;
      const stale = slot - pos.boughtSlot > HOLD_SLOTS;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || stale) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount,
                      max_slippage_bps: SLIPPAGE_BPS });
        pos.selling = true;
      }
    }

    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const [mint, w] of watching) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slots <= 0 || free < STAKE + tx) break;
      if (w.decided || held.has(mint)) continue;
      if (slot - w.createdSlot > MAX_AGE_SLOTS) { w.decided = true; continue; }
      if (w.buys < MIN_BUYS || w.buyers.size < MIN_BUYERS) continue;
      if (w.buySol <= w.sellSol * 2n) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) { w.decided = true; continue; }
      if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
      if (state.maxBuyLamports(mint) < STAKE) continue;
      w.decided = true;
      orders.push({ side: 'buy', mint, quote_lamports: STAKE,
                    max_slippage_bps: SLIPPAGE_BPS });
      held.set(mint, {
        entryPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        boughtSlot: slot, selling: false,
      });
      free -= STAKE + tx;
      slots -= 1;
    }

    if (watching.size > 4000) {
      for (const [mint, w] of watching) {
        if (slot - w.createdSlot > MAX_AGE_SLOTS && !held.has(mint)) watching.delete(mint);
      }
    }
    return orders;
  },
});
