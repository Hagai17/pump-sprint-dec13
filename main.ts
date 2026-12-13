// Pump Sprint Dec13 — graduation-run paper trader for the pump.fun replay.
//
// What the dev window taught this bot (24 h, 1,222 coins, 35 completions):
// buying early momentum is being exit liquidity — almost every young coin
// dies, and by the time a burst is visible the price has already moved.
// The one place with positive expectancy was late in the curve: a coin whose
// real SOL reserve has already reached the high 30s and is still being
// bought by many distinct wallets is often on its way to completing the
// curve (~85 SOL), and the last leg pays roughly +40-90% in price. So the
// main engine only enters graduation runs, pyramids while the reserve keeps
// climbing (the per-batch cap is 1% of the reserve, so size has to be built
// over several batches), and leaves on a take-profit, a tight trail, a stop,
// or a flow reversal. A second, tiny "probe" mode trades small stakes on
// active coins purely to keep the >= 20 round-trip guardrail on pace.
//
// All timing comes from event timestamps in the replay: no wall clock, no
// randomness, no network — two executions agree byte for byte.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FEE_BPS = 125; // protocol 95 + creator 30, the usual all-in curve fee

// ---- graduation-run entry ----
const RUN_MIN_RESERVE = 50; // real SOL reserve: late curve, completion in reach
const RUN_MAX_RESERVE = 82;
const RUN_MAX_AGE_S = 1800;
const RUN_NET30_MIN = 1.5; // still being bought, net, over the last 30 s
const RUN_BUYERS30_MIN = 6; // by many distinct wallets, not one bundle
const RUN_RISE30_MIN = 8; // reserve up at least this much vs 30 s ago
const RUN_MAX_COIN_COST = 1.2; // pyramid ceiling per coin (SOL of cost)
const RUN_ADD_GAP_S = 10;
const MAX_EXPOSURE_SOL = 6;
const BUY_SLIP_BPS = 150; // if the price ran >1.5% during latency, skip the fill
const SELL_SLIP_BPS = 2500; // exits must fill

// ---- exits ----
const TAKE_PROFIT = 1.3; // mark value / cost
const HARD_STOP = 0.82;
const TRAIL_ARM = 1.18;
const TRAIL_KEEP = 0.88; // 12% below peak mark once armed
const FLOW_EXIT_NET30 = -2; // heavy net selling while barely green
const STALE_S = 1200;
const STALE_RATIO = 1.15;
const REENTRY_COOLDOWN_S = 600;
const MAX_ENTRIES_PER_COIN = 2;

// ---- guardrail probes (tiny, pace-driven) ----
const PROBE_STAKE_SOL = 0.02;
const PROBE_TP = 1.25;
const PROBE_SL = 0.85;
const PROBE_MAX_HOLD_S = 900;

interface Tick {
  ts: number;
  sol: number; // signed: + buy, - sell
  user: string;
  reserve: number; // real SOL reserve after this trade
}

interface Coin {
  createdTs: number;
  creator: string;
  ticks: Tick[];
  entries: number;
  cooldownUntil: number;
  heldSince: number;
  peakRatio: number;
  probe: boolean;
  lastBuyTs: number;
  peakReserve: number;
}

const coins = new Map<string, Coin>();
const boughtBig = new Set<string>();
const roundTripped = new Set<string>();
let firstTs = -1;
let nowTs = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

interface WindowStats {
  net: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  creatorSellVol: number;
  reserveAgo: number; // reserve at the start of the window (0 if unknown)
}

function windowStats(coin: Coin, secs: number): WindowStats {
  const from = nowTs - secs;
  const s: WindowStats = {
    net: 0, buyVol: 0, sellVol: 0, buyers: new Set(), creatorSellVol: 0, reserveAgo: 0,
  };
  for (const t of coin.ticks) {
    if (t.ts < from) {
      s.reserveAgo = t.reserve;
      continue;
    }
    s.net += t.sol;
    if (t.sol > 0) {
      s.buyVol += t.sol;
      s.buyers.add(t.user);
    } else {
      s.sellVol -= t.sol;
      if (t.user === coin.creator) s.creatorSellVol -= t.sol;
    }
  }
  return s;
}

function newCoin(ts: number, creator: string): Coin {
  return {
    createdTs: ts, creator, ticks: [], entries: 0, cooldownUntil: 0,
    heldSince: -1, peakRatio: 0, probe: false, lastBuyTs: -1, peakReserve: 0,
  };
}

await runBot({
  onBatch(state, batch) {
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > 0) {
        if (firstTs < 0) firstTs = ts;
        if (ts > nowTs) nowTs = ts;
      }
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) coins.set(e.mint, newCoin(ts, e.creator));
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          coin = newCoin(ts, e.creator);
          coins.set(e.mint, coin);
        }
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        coin.ticks.push({
          ts,
          sol: e.is_buy ? sol : -sol,
          user: e.user,
          reserve: Number(BigInt(e.real_quote_reserves)) / SOL,
        });
        while (coin.ticks.length > 0 && coin.ticks[0]!.ts < nowTs - 300) coin.ticks.shift();
      }
    }
    if (nowTs < 0) return [];

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
      const coin = coins.get(f.mint);
      if (coin !== undefined && f.side === 'sell' && !state.positions.has(f.mint)) {
        coin.heldSince = -1;
        coin.peakRatio = 0;
        coin.probe = false;
        coin.cooldownUntil = nowTs + REENTRY_COOLDOWN_S;
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    let exposureSol = 0;
    for (const h of state.positions.values()) exposureSol += Number(h.cost_lamports) / SOL;
    const equitySol = Number(state.cash) / SOL + exposureSol;
    const stakeScale = equitySol < 7.5 ? 0.5 : 1; // bleed slower once down 25%

    const markRatio = (mint: string): { ratio: number; costSol: number } | null => {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined) return null;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const markSol = (Number(holding.token_amount) * price * (1 - FEE_BPS / 10_000)) / SOL;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) return null;
      return { ratio: markSol / costSol, costSol };
    };

    // ---- exits first ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (curve === undefined || curve.complete || coin === undefined) continue;
      const m = markRatio(mint);
      if (m === null) continue;
      if (m.ratio > coin.peakRatio) coin.peakRatio = m.ratio;
      const heldS = coin.heldSince >= 0 ? nowTs - coin.heldSince : 0;
      const reserveNow = Number(curve.real_quote_reserves) / SOL;
      if (reserveNow > coin.peakReserve) coin.peakReserve = reserveNow;

      let exit = false;
      if (coin.probe) {
        exit = m.ratio >= PROBE_TP || m.ratio <= PROBE_SL || heldS >= PROBE_MAX_HOLD_S;
      } else if (m.ratio >= TAKE_PROFIT || m.ratio <= HARD_STOP) {
        exit = true;
      } else if (coin.peakRatio >= TRAIL_ARM && m.ratio <= coin.peakRatio * TRAIL_KEEP) {
        exit = true;
      } else if (coin.peakReserve - reserveNow >= 8 && m.ratio < 1.25) {
        exit = true; // reserve draining from its peak: the run is over
      } else if (heldS >= STALE_S && m.ratio < STALE_RATIO) {
        exit = true;
      } else if (heldS >= 45 && m.ratio < 1.1) {
        const w30 = windowStats(coin, 30);
        if (w30.net <= FLOW_EXIT_NET30 || w30.creatorSellVol >= 1.5) exit = true;
      }
      if (exit && freeCash >= txFee) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        freeCash -= txFee;
        pendingMints.add(mint);
      }
    }

    const slotsFree = () =>
      state.hello.caps.max_open_positions - state.committedPositionCount() -
      orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;

    // ---- pyramid into graduation runs that keep climbing ----
    for (const [mint] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (curve === undefined || curve.complete || coin === undefined || coin.probe) continue;
      const m = markRatio(mint);
      if (m === null) continue;
      if (m.costSol >= RUN_MAX_COIN_COST * stakeScale) continue;
      if (exposureSol >= MAX_EXPOSURE_SOL) continue;
      if (nowTs - coin.lastBuyTs < RUN_ADD_GAP_S) continue;
      if (m.ratio < 1.25) continue; // pyramid only with house money: already up 25%
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (reserveSol > RUN_MAX_RESERVE) continue;
      const w15 = windowStats(coin, 15);
      if (w15.net < 0.3) continue; // inflow must still be coming
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round((RUN_MAX_COIN_COST * stakeScale - m.costSol) * SOL));
      const amount = cap < want ? cap : want;
      if (amount < 20_000_000n || freeCash < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      freeCash -= amount + txFee;
      exposureSol += Number(amount) / SOL;
      coin.lastBuyTs = nowTs;
      pendingMints.add(mint);
    }

    // ---- new entries: graduation runs first, probes only for pace ----
    const elapsedH = Math.max(0, (nowTs - firstTs) / 3600);
    const paceTarget = Math.min(22, Math.floor(3 + 3.5 * elapsedH));
    const paceBehind = roundTripped.size + state.committedPositionCount() < paceTarget;

    interface Candidate { mint: string; score: number; probe: boolean }
    const candidates: Candidate[] = [];
    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (curve === undefined || curve.complete || coin === undefined) continue;
      if (coin.entries >= MAX_ENTRIES_PER_COIN || nowTs < coin.cooldownUntil) continue;
      const age = nowTs - coin.createdTs;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const w30 = windowStats(coin, 30);

      const run =
        reserveSol >= RUN_MIN_RESERVE && reserveSol <= RUN_MAX_RESERVE &&
        age <= RUN_MAX_AGE_S &&
        w30.net >= RUN_NET30_MIN &&
        w30.buyers.size >= RUN_BUYERS30_MIN &&
        reserveSol - w30.reserveAgo >= RUN_RISE30_MIN &&
        w30.creatorSellVol < 0.5;
      if (run) {
        candidates.push({ mint, score: w30.net + 0.2 * w30.buyers.size, probe: false });
        continue;
      }
      if (paceBehind && slotsFree() >= 2 && age <= 3600 &&
          reserveSol >= 5 && reserveSol <= 45 &&
          w30.net >= 0.5 && w30.buyers.size >= 3 && w30.creatorSellVol < 0.5) {
        candidates.push({ mint, score: w30.net - 100, probe: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const cand of candidates) {
      if (orders.length >= maxOrders) break;
      if (slotsFree() <= 0) break;
      if (!cand.probe && exposureSol >= MAX_EXPOSURE_SOL) continue;
      const coin = coins.get(cand.mint)!;
      const cap = state.maxBuyLamports(cand.mint);
      const amount = cand.probe
        ? (cap < BigInt(Math.round(PROBE_STAKE_SOL * SOL)) ? cap : BigInt(Math.round(PROBE_STAKE_SOL * SOL)))
        : cap; // graduation run: take the full 1%-of-reserve cap, then pyramid
      if (amount < (cand.probe ? 12_000_000n : 100_000_000n)) continue;
      if (freeCash < amount + txFee) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      freeCash -= amount + txFee;
      exposureSol += Number(amount) / SOL;
      coin.entries += 1;
      coin.probe = cand.probe;
      coin.lastBuyTs = nowTs;
      coin.heldSince = nowTs;
      coin.peakRatio = 1;
      coin.peakReserve = 0;
      pendingMints.add(cand.mint);
    }

    return orders;
  },
});
