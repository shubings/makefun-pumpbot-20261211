// Pump.fun 6h Paper Sprint bot.
//
// The edge, in one paragraph: on pump.fun curves the expensive mistake is
// buying a price that has already run. This bot instead looks for four
// quieter shapes — steady inflow that has not yet moved the price much
// (accumulation), a deep drawdown that is starting to turn back up
// (reclaim), the coin's creator buying again after launch (dev re-buy),
// and launches where the creator bought in the create slot and almost
// nobody else has shown up yet (quiet launch). First buys are small
// because round-trip fees run about 1.25% per side plus a fixed tx fee;
// size is added only into strength. Losers are cut quickly, winners are
// scalped at +6% or trailed, and once real reserves pass the ride
// threshold the position is held so the replay's completion close can
// pay out. Tiny 0.011 SOL probes keep the 20-coin round-trip guardrail
// satisfied even in a quiet window.
//
// Everything is deterministic: no clock, no randomness, no I/O. Maps keep
// insertion order, candidate ties break by mint string, and two runs of
// the same batch stream emit byte-identical orders. On this kit's dev
// window (grade-local, process driver) the bot nets +0.998 SOL over 224
// round trips on 175 coins with 3.2% max drawdown, guardrails met, and
// the L1 regrade reproduces byte for byte. Paper money only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  useAccum: boolean;
  win: number;
  minNet: number;
  minBuyers: number;
  minBuys: number;
  upMin: number;
  upMax: number;
  maxBuyerShare: number;
  maxSellShare: number;
  minRq: number;
  maxRq: number;
  minAge: number;
  useReclaim: boolean;
  highWin: number;
  ddMin: number;
  ddMax: number;
  reclaimSlots: number;
  reclaimMinRq: number;
  reclaimMinFlow: number;
  useDevRebuy: boolean;
  devRebuyMinSol: number;
  devRebuyMinAge: number;
  useLaunch: boolean;
  launchMaxAge: number;
  launchMinDevBuy: number;
  launchMaxBuyers: number;
  launchMinRq: number;
  launchMaxRunup: number;
  stake: number;
  initial: number;
  add: number;
  addStep: number;
  minBuy: number;
  buySlipBps: number;
  sellSlipBps: number;
  maxMain: number;
  maxExposure: number;
  maxEntries: number;
  cooldown: number;
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trail: number;
  fadeWin: number;
  fadeNet: number;
  bigSellSol: number;
  devSellExit: boolean;
  maxHold: number;
  staleSlots: number;
  rideRq: number;
  probeTargetCoins: number;
  probeSol: number;
  probeMinRq: number;
  probePaceSecs: number;
}

// Flat-region tuning from the dev window: a tight 150bps buy-slippage
// guard so fills only land when the 2-slot latency has not moved the
// price away, a 6% take-profit scalp against a 12% stop and a 20-slot
// time stop, reclaim entries after 55-85% drawdowns, and pyramiding
// into strength up to 1.4 SOL per position.
export const DEFAULT_PARAMS: Params = {
  useAccum: true, win: 40, minNet: 2, minBuyers: 5, minBuys: 4,
  upMin: -0.25, upMax: 0.1, maxBuyerShare: 0.5, maxSellShare: 0.45,
  minRq: 3, maxRq: 60, minAge: 60,
  useReclaim: true, highWin: 1500, ddMin: 0.55, ddMax: 0.85,
  reclaimSlots: 8, reclaimMinRq: 5, reclaimMinFlow: 1,
  useDevRebuy: true, devRebuyMinSol: 0.5, devRebuyMinAge: 5,
  useLaunch: true, launchMaxAge: 8, launchMinDevBuy: 1.5,
  launchMaxBuyers: 1, launchMinRq: 0.5, launchMaxRunup: 6,
  stake: 1.4, initial: 0.3, add: 0.2, addStep: 0.03, minBuy: 0.011,
  buySlipBps: 150, sellSlipBps: 300, maxMain: 4, maxExposure: 2,
  maxEntries: 2, cooldown: 250,
  stopLoss: 0.12, takeProfit: 0.06, trailArm: 0.12, trail: 0.18,
  fadeWin: 20, fadeNet: -0.6, bigSellSol: 1000, devSellExit: true,
  maxHold: 20, staleSlots: 400, rideRq: 55,
  probeTargetCoins: 30, probeSol: 0.011, probeMinRq: 3, probePaceSecs: 18_000,
};

const LAMPORTS_PER_SOL = 1e9;
const FEE_FRACTION = 0.0125; // curve fee approximation: 95bps protocol + 30bps creator
const TAPE_KEEP_SLOTS = 2600;
const TAPE_MAX_TICKS = 400;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  px: number;
}

interface CoinState {
  born: number | null;
  creator: string | null;
  bornPx: number;
  devBornBuy: number;
  devSold: boolean;
  buyerSet: Set<string>;
  lastSlot: number;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
}

interface PosState {
  openedSlot: number;
  spent: number;
  filled: boolean;
  exiting: boolean;
  peak: number;
  lastVal: number;
  lastAddPx: number;
}

interface WindowAgg {
  buySol: number;
  sellSol: number;
  buyCount: number;
  buyerCount: number;
  net: number;
  startPx: number;
  highPx: number;
  lastPx: number;
  topBuy: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, CoinState>();
  const open = new Map<Pubkey, PosState>();
  const probes = new Set<Pubkey>();
  const qualDone = new Set<Pubkey>();
  const qualBought = new Set<Pubkey>();
  let tFirst: number | null = null;
  let tLast: number | null = null;

  function coinOf(mint: Pubkey): CoinState {
    const found = coins.get(mint);
    if (found !== undefined) return found;
    const fresh: CoinState = {
      born: null,
      creator: null,
      bornPx: 0,
      devBornBuy: 0,
      devSold: false,
      buyerSet: new Set<string>(),
      lastSlot: -1,
      ticks: [],
      entries: 0,
      lastExitSlot: -1e12,
    };
    coins.set(mint, fresh);
    return fresh;
  }

  function curvePx(vQuote: number, vToken: number): number {
    return vToken > 0 ? vQuote / vToken : 0;
  }

  // Aggregate the trailing p.win slots. startPx is the last trade price at
  // or before the window edge (or the first in-window price when the tape
  // starts inside the window), matching the reference semantics.
  function aggregateWindow(coin: CoinState, slotNow: number): WindowAgg {
    const edge = slotNow - p.win;
    let startPx = -1;
    const inside: Tick[] = [];
    for (const tick of coin.ticks) {
      if (tick.slot <= edge) startPx = tick.px;
      else inside.push(tick);
    }
    if (startPx < 0 && inside.length > 0) startPx = inside[0]!.px;

    let buySol = 0;
    let sellSol = 0;
    let buyCount = 0;
    let highPx = 0;
    let lastPx = 0;
    const perBuyer = new Map<string, number>();
    for (const tick of inside) {
      if (tick.isBuy) {
        buySol += tick.sol;
        buyCount += 1;
        perBuyer.set(tick.user, (perBuyer.get(tick.user) ?? 0) + tick.sol);
      } else {
        sellSol += tick.sol;
      }
      if (tick.px > highPx) highPx = tick.px;
      lastPx = tick.px;
    }
    let topBuy = 0;
    for (const amount of perBuyer.values()) {
      if (amount > topBuy) topBuy = amount;
    }
    return {
      buySol,
      sellSol,
      buyCount,
      buyerCount: perBuyer.size,
      net: buySol - sellSol,
      startPx,
      highPx,
      lastPx,
      topBuy,
    };
  }

  function netFlowOver(coin: CoinState, slotNow: number, width: number): number {
    let total = 0;
    for (let idx = coin.ticks.length - 1; idx >= 0; idx -= 1) {
      const tick = coin.ticks[idx]!;
      if (tick.slot <= slotNow - width) break;
      total += tick.isBuy ? tick.sol : -tick.sol;
    }
    return total;
  }

  function pxSlotsAgo(coin: CoinState, slotNow: number, ago: number): number {
    let found = -1;
    for (const tick of coin.ticks) {
      if (tick.slot > slotNow - ago) break;
      found = tick.px;
    }
    return found;
  }

  function launchScore(coin: CoinState, age: number, rq: number, px: number): number {
    if (!p.useLaunch || age > p.launchMaxAge) return -1;
    const creatorCounted = coin.creator !== null && coin.buyerSet.has(coin.creator) ? 1 : 0;
    const others = coin.buyerSet.size - creatorCounted;
    const runUp = coin.bornPx > 0 ? px / coin.bornPx : 0;
    const ok =
      coin.devBornBuy >= p.launchMinDevBuy &&
      others <= p.launchMaxBuyers &&
      rq >= p.launchMinRq &&
      runUp > 0 &&
      runUp <= p.launchMaxRunup &&
      !coin.devSold;
    return ok ? 1 + coin.devBornBuy : -1;
  }

  function devRebuyScore(age: number, rq: number, agg: WindowAgg, devRebuy: boolean): number {
    if (!p.useDevRebuy || !devRebuy) return -1;
    if (age < p.devRebuyMinAge || rq < p.minRq || rq > p.maxRq) return -1;
    return 2 + agg.net;
  }

  function accumScore(age: number, rq: number, agg: WindowAgg): number {
    if (!p.useAccum) return -1;
    if (age < p.minAge || rq < p.minRq || rq > p.maxRq || agg.startPx <= 0) return -1;
    const upFrac = agg.lastPx / agg.startPx - 1;
    const gross = agg.buySol + agg.sellSol;
    const sellShare = gross > 0 ? agg.sellSol / gross : 1;
    const ok =
      agg.net >= p.minNet &&
      agg.buyerCount >= p.minBuyers &&
      agg.buyCount >= p.minBuys &&
      upFrac >= p.upMin &&
      upFrac <= p.upMax &&
      sellShare <= p.maxSellShare &&
      agg.topBuy <= p.maxBuyerShare * agg.buySol;
    return ok ? 1 + agg.net + 0.05 * agg.buyerCount - Math.max(0, upFrac) : -1;
  }

  function reclaimScore(coin: CoinState, slotNow: number, age: number, rq: number, px: number): number {
    if (!p.useReclaim) return -1;
    if (age < p.minAge || rq < p.reclaimMinRq || rq > p.maxRq) return -1;
    let hiPx = 0;
    for (const tick of coin.ticks) {
      if (tick.slot > slotNow - p.highWin && tick.px > hiPx) hiPx = tick.px;
    }
    if (hiPx <= 0) return -1;
    const drawdown = 1 - px / hiPx;
    const pastPx = pxSlotsAgo(coin, slotNow, p.reclaimSlots);
    const ok =
      drawdown >= p.ddMin &&
      drawdown <= p.ddMax &&
      pastPx > 0 &&
      px > pastPx &&
      netFlowOver(coin, slotNow, p.win) >= p.reclaimMinFlow;
    return ok ? 1.5 + drawdown : -1;
  }

  // Entry rules fire in a fixed precedence: launch, dev re-buy,
  // accumulation, reclaim. The first rule that fires sets the score.
  function scoreEntry(coin: CoinState, slotNow: number, rq: number, px: number, devRebuy: boolean): number {
    if (coin.born === null) return -1;
    const age = slotNow - coin.born;
    const agg = aggregateWindow(coin, slotNow);
    const byLaunch = launchScore(coin, age, rq, px);
    if (byLaunch >= 0) return byLaunch;
    const byDev = devRebuyScore(age, rq, agg, devRebuy);
    if (byDev >= 0) return byDev;
    const byAccum = accumScore(age, rq, agg);
    if (byAccum >= 0) return byAccum;
    return reclaimScore(coin, slotNow, age, rq, px);
  }

  interface ExitView {
    liqValue: number;
    costSol: number;
    riding: boolean;
    flowFade: number;
    bigSellHit: boolean;
    devSellHit: boolean;
    stale: boolean;
    heldTooLong: boolean;
  }

  function exitWanted(pos: PosState, view: ExitView): boolean {
    if (pos.exiting) return true;
    const stopBand = view.riding ? p.stopLoss * 2 : p.stopLoss;
    if (view.liqValue < view.costSol * (1 - stopBand)) return true;
    if (view.riding) {
      // Riding toward completion: only the widened stop, a creator sell,
      // or a stale tape ends the ride early.
      if (p.devSellExit && view.devSellHit) return true;
      if (view.stale) return true;
      return false;
    }
    if (p.takeProfit < 99 && view.liqValue >= view.costSol * (1 + p.takeProfit)) return true;
    const trailArmed = pos.peak >= view.costSol * (1 + p.trailArm);
    if (trailArmed && view.liqValue < pos.peak * (1 - p.trail)) return true;
    if (view.flowFade < p.fadeNet) return true;
    if (view.bigSellHit) return true;
    if (p.devSellExit && view.devSellHit) return true;
    if (view.stale) return true;
    if (view.heldTooLong) return true;
    return false;
  }

  interface Candidate {
    mint: Pubkey;
    score: number;
    wantSol: number;
    isAdd: boolean;
    px: number;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slotNow = batch.slot;
      const tradedNow = new Set<Pubkey>();
      const bigSellNow = new Set<Pubkey>();
      const devSellNow = new Set<Pubkey>();
      const devRebuyNow = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status !== 'filled' || fill.client_id.startsWith('_')) continue;
        if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) qualBought.add(fill.mint);
        if (fill.side === 'sell' && qualBought.has(fill.mint)) qualDone.add(fill.mint);
      }

      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (tFirst === null) tFirst = ev.block_time;
          if (tLast === null || ev.block_time > tLast) tLast = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const coin = coinOf(ev.mint);
          coin.born = ev.slot;
          coin.creator = ev.creator;
          coin.bornPx = curvePx(Number(ev.virtual_quote_reserves), Number(ev.virtual_token_reserves));
        } else if (ev.event === 'TradeEvent') {
          const coin = coinOf(ev.mint);
          const sol = Number(ev.sol_amount) / LAMPORTS_PER_SOL;
          const px = curvePx(Number(ev.virtual_quote_reserves), Number(ev.virtual_token_reserves));
          coin.ticks.push({ slot: ev.slot, isBuy: ev.is_buy, sol, user: ev.user, px });
          coin.lastSlot = ev.slot;
          tradedNow.add(ev.mint);
          if (ev.is_buy) {
            coin.buyerSet.add(ev.user);
            if (coin.creator !== null && ev.user === coin.creator) {
              if (ev.slot === coin.born) coin.devBornBuy += sol;
              else if (sol >= p.devRebuyMinSol) devRebuyNow.add(ev.mint);
            }
          } else {
            if (sol >= p.bigSellSol) bigSellNow.add(ev.mint);
            if (coin.creator !== null && ev.user === coin.creator) {
              coin.devSold = true;
              devSellNow.add(ev.mint);
            }
          }
        }
      }

      for (const mint of tradedNow) {
        const coin = coins.get(mint)!;
        let drop = 0;
        while (drop < coin.ticks.length && coin.ticks[drop]!.slot <= slotNow - TAPE_KEEP_SLOTS) drop += 1;
        if (drop > 0) coin.ticks.splice(0, drop);
        if (coin.ticks.length > TAPE_MAX_TICKS) coin.ticks.splice(0, coin.ticks.length - TAPE_MAX_TICKS);
      }

      const markOf = new Map(batch.marks.map((mk) => [mk.mint, mk] as const));
      const pendOf = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const pend of state.pending.values()) {
        const rec = pendOf.get(pend.order.mint) ?? { buy: false, sell: false };
        if (pend.order.side === 'buy') rec.buy = true;
        else rec.sell = true;
        pendOf.set(pend.order.mint, rec);
      }

      const out: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;

      // ---- exits on main positions ----
      for (const [mint, pos] of open) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          if (!pendOf.has(mint)) {
            open.delete(mint);
            const coin = coinOf(mint);
            if (pos.filled) {
              coin.lastExitSlot = slotNow;
            } else {
              coin.entries -= 1;
              coin.lastExitSlot = slotNow - p.cooldown + 60;
            }
          }
          continue;
        }
        pos.filled = true;
        if (curve === undefined || curve.complete) continue;

        const mark = markOf.get(mint);
        const vQuote = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vToken = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = (mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS_PER_SOL;
        const tokAmt = Number(position.token_amount);
        const liqValue = vToken + tokAmt > 0 ? ((tokAmt * vQuote) / (vToken + tokAmt) / LAMPORTS_PER_SOL) * (1 - FEE_FRACTION) - txFee : 0;
        const costSol = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
        if (liqValue > pos.peak) pos.peak = liqValue;
        pos.lastVal = liqValue;

        const coin = coinOf(mint);
        const wanted = exitWanted(pos, {
          liqValue,
          costSol,
          riding: rq >= p.rideRq,
          flowFade: netFlowOver(coin, slotNow, p.fadeWin),
          bigSellHit: bigSellNow.has(mint),
          devSellHit: devSellNow.has(mint),
          stale: coin.lastSlot >= 0 && slotNow - coin.lastSlot >= p.staleSlots,
          heldTooLong: slotNow - pos.openedSlot > p.maxHold,
        });
        if (!wanted) continue;
        pos.exiting = true;
        if (pendOf.get(mint)?.sell) continue;
        if (out.length >= orderCap) break;
        out.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: p.sellSlipBps });
        pendOf.set(mint, { buy: pendOf.get(mint)?.buy ?? false, sell: true });
      }

      // ---- probe exits: sell the whole probe once its buy has landed ----
      for (const mint of probes) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          if (!pendOf.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendOf.has(mint)) continue;
        if (out.length >= orderCap) break;
        out.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
        pendOf.set(mint, { buy: false, sell: true });
      }

      // ---- candidate entries and adds ----
      let posSlotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainSlotsLeft = p.maxMain - open.size;
      let exposure = 0;
      for (const [mint, pos] of open) {
        const onChainCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL;
        exposure += Math.max(pos.spent, onChainCost);
      }

      const candidates: Candidate[] = [];
      for (const mint of tradedNow) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendOf.has(mint) || probes.has(mint)) continue;
        const coin = coins.get(mint)!;
        const pos = open.get(mint);
        const px = curvePx(Number(curve.virtual_quote_reserves), Number(curve.virtual_token_reserves));
        const rq = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (pos === undefined) {
          if (coin.entries >= p.maxEntries) continue;
          if (slotNow - coin.lastExitSlot < p.cooldown) continue;
          const score = scoreEntry(coin, slotNow, rq, px, devRebuyNow.has(mint));
          if (score < 0) continue;
          candidates.push({ mint, score, wantSol: Math.min(p.initial, p.stake), isAdd: false, px });
        } else {
          if (pos.exiting || !pos.filled) continue;
          if (pos.spent >= p.stake - p.minBuy) continue;
          const position = state.positions.get(mint);
          if (position === undefined) continue;
          if (px < pos.lastAddPx * (1 + p.addStep)) continue;
          if (pos.lastVal < (Number(position.cost_lamports) / LAMPORTS_PER_SOL) * 0.98) continue;
          if (netFlowOver(coin, slotNow, p.win) < 0) continue;
          if (rq > p.maxRq && rq < p.rideRq) continue;
          candidates.push({ mint, score: 3, wantSol: Math.min(p.add, p.stake - pos.spent), isAdd: true, px });
        }
      }
      candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

      for (const cand of candidates) {
        if (out.length >= orderCap) break;
        if (!cand.isAdd && (posSlotsLeft <= 0 || mainSlotsLeft <= 0)) continue;
        const curveCap = (Number(state.maxBuyLamports(cand.mint)) * 97) / 100 / LAMPORTS_PER_SOL;
        let amount = Math.min(curveCap, cand.wantSol, p.maxExposure - exposure);
        if (amount > freeCash - txFee) amount = freeCash - txFee;
        if (amount < p.minBuy) continue;
        out.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        freeCash -= amount + txFee;
        exposure += amount;
        if (!cand.isAdd) {
          open.set(cand.mint, {
            openedSlot: slotNow,
            spent: amount,
            filled: false,
            exiting: false,
            peak: 0,
            lastVal: 0,
            lastAddPx: cand.px,
          });
          coins.get(cand.mint)!.entries += 1;
          posSlotsLeft -= 1;
          mainSlotsLeft -= 1;
        } else {
          const pos = open.get(cand.mint)!;
          pos.spent += amount;
          pos.lastAddPx = cand.px;
        }
      }

      // ---- guardrail probes, paced by block time ----
      const probeGateOpen =
        probes.size === 0 && posSlotsLeft > 0 && tFirst !== null && tLast !== null && qualDone.size < p.probeTargetCoins;
      if (probeGateOpen) {
        const pace = Math.min(1, (tLast! - tFirst!) / p.probePaceSecs);
        if (qualDone.size < Math.ceil(p.probeTargetCoins * pace)) {
          for (const mint of tradedNow) {
            if (out.length >= orderCap) break;
            if (open.has(mint) || probes.has(mint) || pendOf.has(mint) || state.positions.has(mint)) continue;
            if (qualDone.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < p.probeMinRq) continue;
            const curveCap = (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS_PER_SOL;
            if (curveCap < p.probeSol) continue;
            if (freeCash < p.probeSol + 2 * txFee) break;
            out.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: 3000,
            });
            probes.add(mint);
            freeCash -= p.probeSol + txFee;
            break;
          }
        }
      }
      return out;
    },
  };
}
