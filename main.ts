// Pump.fun 6H paper sprint bot: momentum ignition with fast, fee-aware exits.
//
// Idea: most new bonding curves die quietly; the ones that pay are the ones where many
// distinct buyers pile in over a couple of minutes and the real SOL reserve climbs fast.
// This bot waits for that ignition signature (unique buyers, buy/sell flow imbalance,
// reserve in a tradable band, price confirming) and rides it briefly. Every round trip
// pays ~1.25% curve fees each way plus a fixed priority fee, so trades are few, sized
// at the harness cap (1% of real reserve), and exits are decisive: take profit, trailing
// stop once well in profit, hard stop, flow-reversal exit, creator-dump exit, time stop
// and inactivity exit. It only opens positions in the first ~6 hours of the replay (the
// final window's length) and keeps a pace check so the guardrail of round trips of at
// least 0.01 SOL on at least 20 coins is met even in a quiet window: if it falls behind
// pace, entry filters relax in two steps. Deterministic: event timestamps only, no
// clock, no randomness, no network; ties break by mint address.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SEC = 21_600; // final window: 6 hours
const LAST_ENTRY_SEC = 20_700; // no fresh buys in the last 15 minutes
const MAX_STAKE_SOL = 0.55;
const MIN_STAKE_SOL = 0.03;
const FEE_RATE = 0.0125; // protocol 95bps + creator 30bps fallback
const TAKE_PROFIT = 1.45; // sell everything at +45% net of estimated fees
const TRAIL_ARM = 1.25; // trailing stop arms at +25%
const TRAIL_GIVEBACK = 0.82; // ...and exits on an 18% fall from the peak ratio
const STOP_LOSS = 0.8; // hard stop at -20% net
const SOFT_TIME_STOP_SEC = 900; // after 15 min, leave unless clearly winning
const HARD_TIME_STOP_SEC = 2_400; // after 40 min, leave regardless
const INACTIVE_SEC = 300; // no trades for 5 min: the coin is dead, leave
const ROUND_TRIP_TARGET = 20;
const ROUND_TRIP_MIN_SOL = 0.01;

interface FlowTick {
  ts: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string;
  createdTs: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeTs: number;
  trades: number;
  buyers: Set<string>;
  flow: FlowTick[]; // last ~10 minutes of trades, pruned as time passes
  priceHist: { ts: number; price: number }[];
  creatorSoldSol: number;
  creatorSoldAfterEntrySol: number;
  exits: number;
  entryTs: number; // 0 when not holding
  peakRatio: number;
  buyQuoteSol: number; // filled buy size for the round-trip guardrail
}

const coins = new Map<string, Coin>();
const roundTripMints = new Set<string>();
let firstTs = 0;
let nowTs = 0;
let peakEquitySol = 10;

function coinFor(mint: string, ts: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      creator: '',
      createdTs: ts,
      firstPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      lastTradeTs: ts,
      trades: 0,
      buyers: new Set<string>(),
      flow: [],
      priceHist: [],
      creatorSoldSol: 0,
      creatorSoldAfterEntrySol: 0,
      exits: 0,
      entryTs: 0,
      peakRatio: 1,
      buyQuoteSol: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin): void {
  const cutoff = nowTs - 660;
  let drop = 0;
  while (drop < c.flow.length && c.flow[drop].ts < cutoff) drop++;
  if (drop > 0) c.flow.splice(0, drop);
  let pdrop = 0;
  while (pdrop < c.priceHist.length && c.priceHist[pdrop].ts < cutoff) pdrop++;
  if (pdrop > 0) c.priceHist.splice(0, pdrop);
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: Set<string>;
}

function flowWindow(c: Coin, seconds: number): FlowStats {
  const out: FlowStats = { buySol: 0, sellSol: 0, buys: 0, buyers: new Set<string>() };
  const cutoff = nowTs - seconds;
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const t = c.flow[i];
    if (t.ts < cutoff) break;
    if (t.buy) {
      out.buySol += t.sol;
      out.buys++;
      out.buyers.add(t.user);
    } else {
      out.sellSol += t.sol;
    }
  }
  return out;
}

function priceAgo(c: Coin, seconds: number): number {
  const cutoff = nowTs - seconds;
  let best = 0;
  for (const p of c.priceHist) {
    if (p.ts <= cutoff) best = p.price;
    else break;
  }
  return best > 0 ? best : c.firstPrice;
}

/** Estimated net SOL from selling the whole position into the curve right now. */
function sellEstimateSol(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
  txFeeSol: number,
): number {
  if (tokens <= 0n || virtualToken <= 0n) return 0;
  const t = Number(tokens);
  const gross = (Number(virtualQuote) * t) / (Number(virtualToken) + t) / SOL;
  return gross * (1 - FEE_RATE) - txFeeSol;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const txFeeSol = Number(state.txFeeLamports()) / SOL;
    const touched = new Set<string>();

    // ---- ingest events: per-coin flow, buyers, price path, creator behaviour
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > nowTs) nowTs = ts;
      if (firstTs === 0) firstTs = ts;
      const c = coinFor(e.mint, ts);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdTs = ts;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        const price = vt > 0 ? vq / vt : 0;
        c.trades++;
        c.lastTradeTs = ts;
        if (price > 0) {
          if (c.firstPrice === 0) c.firstPrice = price;
          c.lastPrice = price;
          if (price > c.peakPrice) c.peakPrice = price;
          c.priceHist.push({ ts, price });
        }
        c.flow.push({ ts, buy: e.is_buy, sol, user: e.user });
        if (e.is_buy) {
          c.buyers.add(e.user);
        } else if (e.user === c.creator && c.creator !== '') {
          c.creatorSoldSol += sol;
          if (c.entryTs > 0) c.creatorSoldAfterEntrySol += sol;
        }
        prune(c);
      }
    }
    if (firstTs === 0) return orders;
    const elapsed = nowTs - firstTs;

    // ---- fills: round-trip bookkeeping and entry stamps
    for (const f of batch.fills) {
      const c = coins.get(f.mint);
      if (c === undefined || f.status !== 'filled') continue;
      if (f.side === 'buy') {
        c.buyQuoteSol = Number(BigInt(f.quote_lamports)) / SOL;
        c.entryTs = nowTs;
        c.peakRatio = 1;
        c.creatorSoldAfterEntrySol = 0;
      } else {
        if (c.buyQuoteSol >= ROUND_TRIP_MIN_SOL) roundTripMints.add(f.mint);
        if (c.entryTs > 0) {
          c.exits++;
          c.entryTs = 0;
          c.buyQuoteSol = 0;
        }
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- equity / drawdown guard
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equitySol += sellEstimateSol(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          txFeeSol,
        );
      }
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;

    // ---- exits first: free the slot before considering entries
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const valueSol = sellEstimateSol(
        pos.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        txFeeSol,
      );
      const ratio = valueSol / costSol;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const heldSec = c.entryTs > 0 ? nowTs - c.entryTs : 0;
      const recent = flowWindow(c, 60);
      const flowReversal =
        recent.sellSol > 0.8 && recent.sellSol > 2 * recent.buySol && ratio < 1.1;
      const shouldSell =
        ratio >= TAKE_PROFIT ||
        (c.peakRatio >= TRAIL_ARM && ratio <= c.peakRatio * TRAIL_GIVEBACK) ||
        ratio <= STOP_LOSS ||
        flowReversal ||
        c.creatorSoldAfterEntrySol > 0.3 ||
        (heldSec > SOFT_TIME_STOP_SEC && ratio < 1.15) ||
        heldSec > HARD_TIME_STOP_SEC ||
        nowTs - c.lastTradeTs > INACTIVE_SEC;
      if (shouldSell && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 2_500,
        });
        pendingSell.add(mint);
      }
    }

    // ---- entries
    if (elapsed > LAST_ENTRY_SEC) return orders;
    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount() + pendingSell.size;
    if (slotsFree <= 0) return orders;

    // guardrail pace: how many round trips should be banked by now, with headroom
    const paceNeeded = Math.min(
      ROUND_TRIP_TARGET,
      Math.ceil((elapsed / WINDOW_SEC) * ROUND_TRIP_TARGET * 1.4),
    );
    const banked = roundTripMints.size + state.positions.size;
    const behindPace = banked < paceNeeded;
    const desperate = elapsed > WINDOW_SEC - 3_600 && banked < ROUND_TRIP_TARGET;

    interface Candidate {
      mint: string;
      score: number;
      stakeSol: number;
    }
    const candidates: Candidate[] = [];

    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (c.exits > 0) continue; // one ride per coin; no revenge re-entry
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const ageSec = nowTs - c.createdTs;
      if (nowTs - c.lastTradeTs > 45) continue; // must be trading right now
      if (c.firstPrice <= 0 || c.lastPrice <= 0) continue;

      const flow120 = flowWindow(c, 120);
      const momentum = c.lastPrice / Math.max(priceAgo(c, 120), 1e-18);
      const fromBirth = c.lastPrice / c.firstPrice;
      const offPeak = c.peakPrice > 0 ? c.lastPrice / c.peakPrice : 1;

      let ok: boolean;
      if (desperate) {
        // Guardrail rescue: any live coin with a tradable reserve; small stake,
        // the normal exit rules close it into a counted round trip.
        ok = realSol >= 1 && c.buyers.size >= 4 && flow120.buySol >= 0.3 && capSol >= 0.02;
      } else if (behindPace) {
        ok =
          ageSec >= 15 &&
          ageSec <= 3_600 &&
          realSol >= 2 &&
          realSol <= 70 &&
          c.buyers.size >= 7 &&
          c.trades >= 15 &&
          flow120.buySol >= 0.6 &&
          flow120.buySol >= 1.5 * flow120.sellSol &&
          flow120.buyers.size >= 4 &&
          momentum >= 1.05 &&
          fromBirth <= 8 &&
          offPeak >= 0.8 &&
          c.creatorSoldSol < 1.5;
      } else {
        ok =
          ageSec >= 20 &&
          ageSec <= 1_800 &&
          realSol >= 3 &&
          realSol <= 55 &&
          c.buyers.size >= 7 &&
          c.trades >= 14 &&
          flow120.buySol >= 0.7 &&
          flow120.buySol >= 1.7 * flow120.sellSol &&
          flow120.buys >= 5 &&
          flow120.buyers.size >= 4 &&
          momentum >= 1.1 &&
          fromBirth <= 6 &&
          offPeak >= 0.85 &&
          c.creatorSoldSol < 1;
      }
      if (!ok) continue;

      let stakeSol = Math.min(MAX_STAKE_SOL, capSol * 0.98);
      if (desperate) stakeSol = Math.min(0.05, capSol * 0.98);
      if (drawdown > 0.25) stakeSol *= 0.5;
      if (stakeSol < MIN_STAKE_SOL) continue;

      const score =
        Math.log1p(flow120.buySol) * 2 +
        Math.log1p(c.buyers.size) +
        Math.min(momentum - 1, 1) * 2 -
        Math.max(0, fromBirth - 3) * 0.3;
      candidates.push({ mint, score, stakeSol });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let freeSol = Number(state.freeCashLamports()) / SOL;
    let newBuys = 0;
    for (const cand of candidates) {
      if (slotsFree <= 0 || newBuys >= 2) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeSol < cand.stakeSol + txFeeSol) continue;
      if (drawdown > 0.4 && !desperate) break; // protect the 50% drawdown guardrail
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(cand.stakeSol * SOL)),
        max_slippage_bps: 1_500,
      });
      freeSol -= cand.stakeSol + txFeeSol;
      slotsFree--;
      newBuys++;
    }
    return orders;
  },
});
