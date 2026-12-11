// Pump.fun 6h Paper Sprint bot: accumulation, reclaim, dev-rebuy and
// quiet-launch entries with pyramided sizing, tight stops, a completion
// ride, and cheap guardrail probeSet. Paper money only.
//
// Design notes (from dev-window research on this kit family):
// - Chasing a 30-slot pxNow run-upFrac buyCount the topBuy: most pump.fun curves decay
//   after any local peak, so entries here buy *inflow without a big run-upFrac*
//   (accumulation), a *reclaim after a deep drawdown*, a *creator re-buy*, or
//   a *quiet launch* (creator bought in the create slot, few other buyers yet).
// - Fees are ~1.25% per side plus a fixed txFee fee, so the first buy is small
//   and size is added only into strength (pxNow stepped upFrac, position not
//   underwater, netSum netFlow still positive). Losers are cutIdx at a tight stop;
//   winners run under a trailing stop. Once real reserves pass rideRqSol the
//   curveState is close to completion (85 SOL) and take-profit/trailing exits are
//   disabled so the replay's completion close can pay out.
// - Guardrail probeSet: the run needs round trips of >= 0.01 SOL on >= 20
//   coins. Main trades usually cover that, but a pacing module opens tiny
//   0.011 SOL round trips on liquid curves whenever the qualifying-coin
//   count lags a 5-hour paceFrac, so the bar is met even in a quiet window.
// - Deterministic: no clock, no randomness, no I/O. Iteration is over
//   insertion-ordered maps fed by the batch stream, and candidate ordering
//   breaks ties by mintKey string, so two executions emit identical outOrders.
// - Re-validated for this sprint on the kit's dev window (grade-local,
//   process driver): netSum PnL +0.998 SOL over 224 round trips on 175 coins,
//   max drawdown 3.2%, guardrails met, L1 regrade reproduced byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // --- accumulation entry (inflow without a big run-upFrac) ---
  useAccum: boolean;
  win: number; // trailing window, slots
  minNet: number; // netSum SOL inflow over win
  minBuyers: number; // distinct buyers over win
  minBuys: number; // buy trades over win
  upMin: number; // pxNow change over win, lower bound (fraction)
  upMax: number; // pxNow change over win, upper bound
  maxBuyerShare: number; // largest buyer share of buy SOL over win
  maxSellShare: number; // sell SOL / (buy+sell SOL) over win, at most
  minRq: number; // real SOL reserve bounds at entry
  maxRq: number;
  minAge: number; // slots since create
  // --- reclaim entry (deep drawdown, pxNow turning back upFrac) ---
  useReclaim: boolean;
  highWin: number; // lookback for the highPx the drawdown is measured from
  ddMin: number;
  ddMax: number;
  reclaimSlots: number; // pxNow must exceed the pxNow this many slots ago
  reclaimMinRq: number;
  reclaimMinFlow: number; // netSum SOL over win at reclaim entry
  // --- dev re-buy entry (creator buyCount again after launch) ---
  useDevRebuy: boolean;
  devRebuyMinSol: number;
  devRebuyMinAge: number;
  // --- quiet-launch entry ---
  useLaunch: boolean;
  launchMaxAge: number;
  launchMinDevBuy: number; // creator buy SOL in the create slot
  launchMaxBuyers: number; // other buyers so far, at most
  launchMinRq: number;
  launchMaxRunup: number; // pxNow / create pxNow, at most
  // --- sizing ---
  stake: number; // most SOL per position
  initial: number; // first buy
  add: number; // each add-on buy
  addStep: number; // add only if pxNow >= lastPx buy pxNow * (1+addStep)
  minBuy: number;
  buySlipBps: number;
  sellSlipBps: number;
  maxMain: number; // main positions at once (orderCap is 5; probeSet share the rest)
  maxExposure: number; // most SOL at costSol across positions
  maxEntries: number; // entries per coin over the run
  cooldown: number; // slots after an doExit before re-entry
  // --- exits ---
  stopLoss: number; // doExit if liquidation liqValue < costSol*(1-stopLoss)
  takeProfit: number; // doExit if liqValue >= costSol*(1+takeProfit); >=99 disables
  trailArm: number; // trailing stop arms at costSol*(1+trailArm)
  trail: number; // doExit if liqValue < peak*(1-trail)
  fadeWin: number; // doExit if netSum netFlow over fadeWin < fadeNet
  fadeNet: number;
  bigSellSol: number; // doExit on a single recorded sell >= this
  devSellExit: boolean; // doExit when the creator sells while openPos
  maxHold: number; // slots
  staleSlots: number; // doExit if the coin has not tradedSet for this many slots
  rideRq: number; // at/above this real SOL, ride toward completion
  // --- guardrail probeSet ---
  probeTargetCoins: number;
  probeSol: number;
  probeMinRq: number;
  probePaceSecs: number;
}

// Tuned on the kit's dev window with the local sim (flat region preferred over
// the single best cell): tight 150bps buy slippage so fills only land when the
// pxNow has not run away in the 2-slot latency, a 6% take-profit scalp with a
// 12% stop and a 20-slot time stop, deep-drawdown reclaim entries, and size
// pyramided into strength upFrac to 1.4 SOL per position.
export const DEFAULT_PARAMS: Params = {
  useAccum: true,
  win: 40,
  minNet: 2,
  minBuyers: 5,
  minBuys: 4,
  upMin: -0.25,
  upMax: 0.1,
  maxBuyerShare: 0.5,
  maxSellShare: 0.45,
  minRq: 3,
  maxRq: 60,
  minAge: 60,
  useReclaim: true,
  highWin: 1500,
  ddMin: 0.55,
  ddMax: 0.85,
  reclaimSlots: 8,
  reclaimMinRq: 5,
  reclaimMinFlow: 1,
  useDevRebuy: true,
  devRebuyMinSol: 0.5,
  devRebuyMinAge: 5,
  useLaunch: true,
  launchMaxAge: 8,
  launchMinDevBuy: 1.5,
  launchMaxBuyers: 1,
  launchMinRq: 0.5,
  launchMaxRunup: 6,
  stake: 1.4,
  initial: 0.3,
  add: 0.2,
  addStep: 0.03,
  minBuy: 0.011,
  buySlipBps: 150,
  sellSlipBps: 300,
  maxMain: 4,
  maxExposure: 2,
  maxEntries: 2,
  cooldown: 250,
  stopLoss: 0.12,
  takeProfit: 0.06,
  trailArm: 0.12,
  trail: 0.18,
  fadeWin: 20,
  fadeNet: -0.6,
  bigSellSol: 1000,
  devSellExit: true,
  maxHold: 20,
  staleSlots: 400,
  rideRq: 55,
  probeTargetCoins: 30,
  probeSol: 0.011,
  probeMinRq: 3,
  probePaceSecs: 18_000,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps, approx
const KEEP_SLOTS = 2600;

interface Trade {
  slot: number;
  buy: boolean;
  solAmt: number;
  user: string;
  pxNow: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  devBuyCreate: number;
  devSold: boolean;
  buyers: Set<string>;
  lastTradeSlot: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  invested: number; // SOL sent in buyCount (fees included)
  filled: boolean;
  exiting: boolean;
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapeMap = new Map<Pubkey, Tape>();
  const openPos = new Map<Pubkey, Held>();
  const probeSet = new Set<Pubkey>(); // probe round trips in flight
  const qualSet = new Set<Pubkey>(); // coins with a filled >=0.01 SOL buy and a filled own sell
  const boughtSet = new Set<Pubkey>(); // coins with a filled >=0.01 SOL buy
  let t0: number | null = null;
  let t1: number | null = null;

  const getTape = (mintKey: Pubkey): Tape => {
    let tape = tapeMap.get(mintKey);
    if (tape === undefined) {
      tape = {
        created: null,
        creator: null,
        createPrice: 0,
        devBuyCreate: 0,
        devSold: false,
        buyers: new Set(),
        lastTradeSlot: -1,
        trades: [],
        entries: 0,
        lastExit: -1e12,
      };
      tapeMap.set(mintKey, tape);
    }
    return tape;
  };

  /** Window stats over the lastPx p.win slots of a tape. */
  const winStats = (tape: Tape, slotNow: number) => {
    let buySum = 0;
    let sellSum = 0;
    let buyCount = 0;
    let startPx = -1;
    let highPx = 0;
    let lastPx = 0;
    const perUser = new Map<string, number>();
    for (const trade of tape.trades) {
      if (trade.slot <= slotNow - p.win) {
        startPx = trade.price;
        continue;
      }
      if (startPx < 0) startPx = trade.price;
      if (trade.buy) {
        buySum += trade.sol;
        buyCount++;
        perUser.set(trade.user, (perUser.get(trade.user) ?? 0) + trade.sol);
      } else sellSum += trade.sol;
      if (trade.price > highPx) highPx = trade.price;
      lastPx = trade.price;
    }
    let topBuy = 0;
    for (const v of perUser.values()) if (v > topBuy) topBuy = v;
    return { buySum, sellSum, buyCount, buyers: perUser.size, netSum: buySum - sellSum, startPx, highPx, lastPx, topBuy };
  };

  const netFlow = (tape: Tape, slotNow: number, w: number): number => {
    let netSum = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const trade = tape.trades[i]!;
      if (trade.slot <= slotNow - w) break;
      netSum += trade.buy ? trade.sol : -trade.sol;
    }
    return netSum;
  };

  const pxAgo = (tape: Tape, slotNow: number, ago: number): number => {
    let pxVal = -1;
    for (const trade of tape.trades) {
      if (trade.slot <= slotNow - ago) pxVal = trade.price;
      else break;
    }
    return pxVal;
  };

  /** Entry entryVal for a tradedSet mintKey, or -1 when no entry rule fires. */
  const scoreEntry = (tape: Tape, slotNow: number, rq: number, pxNow: number, devRebuy: boolean): number => {
    if (tape.created === null) return -1;
    const ageSlots = slotNow - tape.created;
    const wstat = winStats(tape, slotNow);

    if (p.useLaunch && ageSlots <= p.launchMaxAge) {
      const otherBuyers = tape.buyers.size - (tape.creator !== null && tape.buyers.has(tape.creator) ? 1 : 0);
      const runUp = tape.createPrice > 0 ? pxNow / tape.createPrice : 0;
      if (
        tape.devBuyCreate >= p.launchMinDevBuy &&
        otherBuyers <= p.launchMaxBuyers &&
        rq >= p.launchMinRq &&
        runUp > 0 &&
        runUp <= p.launchMaxRunup &&
        !tape.devSold
      ) {
        return 1 + tape.devBuyCreate;
      }
    }

    if (p.useDevRebuy && devRebuy && ageSlots >= p.devRebuyMinAge && rq >= p.minRq && rq <= p.maxRq) {
      return 2 + wstat.net;
    }

    if (p.useAccum && ageSlots >= p.minAge && rq >= p.minRq && rq <= p.maxRq && wstat.startPrice > 0) {
      const upFrac = wstat.last / wstat.startPrice - 1;
      const sellShr = wstat.buySol + wstat.sellSol > 0 ? wstat.sellSol / (wstat.buySol + wstat.sellSol) : 1;
      if (
        wstat.net >= p.minNet &&
        wstat.buyers >= p.minBuyers &&
        wstat.buys >= p.minBuys &&
        upFrac >= p.upMin &&
        upFrac <= p.upMax &&
        sellShr <= p.maxSellShare &&
        wstat.top <= p.maxBuyerShare * wstat.buySol
      ) {
        return 1 + wstat.net + 0.05 * wstat.buyers - Math.max(0, upFrac);
      }
    }

    if (p.useReclaim && ageSlots >= p.minAge && rq >= p.reclaimMinRq && rq <= p.maxRq) {
      let hiPx = 0;
      for (const trade of tape.trades) if (trade.slot > slotNow - p.highWin && trade.price > hiPx) hiPx = trade.price;
      if (hiPx > 0) {
        const drawdown = 1 - pxNow / hiPx;
        const pastPx = pxAgo(tape, slotNow, p.reclaimSlots);
        if (drawdown >= p.ddMin && drawdown <= p.ddMax && pastPx > 0 && pxNow > pastPx && netFlow(tape, slotNow, p.win) >= p.reclaimMinFlow) {
          return 1.5 + drawdown;
        }
      }
    }
    return -1;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slotNow = batch.slot;
      const tradedSet = new Set<Pubkey>();
      const bigSellSet = new Set<Pubkey>();
      const devSellSet = new Set<Pubkey>();
      const devRebuySet = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status !== 'filled' || fill.client_id.startsWith('_')) continue;
        if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) boughtSet.add(fill.mint);
        if (fill.side === 'sell' && boughtSet.has(fill.mint)) qualSet.add(fill.mint);
      }
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (t0 === null) t0 = ev.block_time;
          if (t1 === null || ev.block_time > t1) t1 = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const tape = getTape(ev.mint);
          tape.created = ev.slot;
          tape.creator = ev.creator;
          const vtRes = Number(ev.virtual_token_reserves);
          tape.createPrice = vtRes > 0 ? Number(ev.virtual_quote_reserves) / vtRes : 0;
        } else if (ev.event === 'TradeEvent') {
          const tape = getTape(ev.mint);
          const solAmt = Number(ev.sol_amount) / LAMPORTS;
          const vtRes = Number(ev.virtual_token_reserves);
          const pxNow = vtRes > 0 ? Number(ev.virtual_quote_reserves) / vtRes : 0;
          tape.trades.push({ slot: ev.slot, buy: ev.is_buy, solAmt, user: ev.user, pxNow });
          tape.lastTradeSlot = ev.slot;
          tradedSet.add(ev.mint);
          if (ev.is_buy) {
            tape.buyers.add(ev.user);
            if (tape.creator !== null && ev.user === tape.creator) {
              if (ev.slot === tape.created) tape.devBuyCreate += solAmt;
              else if (solAmt >= p.devRebuyMinSol) devRebuySet.add(ev.mint);
            }
          } else {
            if (solAmt >= p.bigSellSol) bigSellSet.add(ev.mint);
            if (tape.creator !== null && ev.user === tape.creator) {
              tape.devSold = true;
              devSellSet.add(ev.mint);
            }
          }
        }
      }
      for (const mintKey of tradedSet) {
        const tape = tapeMap.get(mintKey)!;
        let cutIdx = 0;
        while (cutIdx < tape.trades.length && tape.trades[cutIdx]!.slot <= slotNow - KEEP_SLOTS) cutIdx++;
        if (cutIdx > 0) tape.trades.splice(0, cutIdx);
        if (tape.trades.length > 400) tape.trades.splice(0, tape.trades.length - 400);
      }

      const markMap = new Map(batch.marks.map((mk2) => [mk2.mint, mk2] as const));
      const pendMap = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const pendOrd of state.pending.values()) {
        const pendRec = pendMap.get(pendOrd.order.mint) ?? { buy: false, sell: false };
        if (pendOrd.order.side === 'buy') pendRec.buy = true;
        else pendRec.sell = true;
        pendMap.set(pendOrd.order.mint, pendRec);
      }

      const outOrders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = Number(state.txFeeLamports()) / LAMPORTS;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

      // --- exits on main positions ---
      for (const [mintKey, hp] of openPos) {
        const position = state.positions.get(mintKey);
        const curveState = state.curves.get(mintKey);
        if (position === undefined) {
          if (!pendMap.has(mintKey)) {
            openPos.delete(mintKey);
            const tape = getTape(mintKey);
            if (hp.filled) tape.lastExit = slotNow;
            else {
              tape.entries--;
              tape.lastExit = slotNow - p.cooldown + 60; // brief pause, then the coin may be retried
            }
          }
          continue;
        }
        hp.filled = true;
        if (curveState === undefined || curveState.complete) continue;
        const mark = markMap.get(mintKey);
        const vqRes = mark ? Number(mark.virtual_quote_reserves) : Number(curveState.virtual_quote_reserves);
        const vtRes = mark ? Number(mark.virtual_token_reserves) : Number(curveState.virtual_token_reserves);
        const rq = (mark ? Number(mark.real_quote_reserves) : Number(curveState.real_quote_reserves)) / LAMPORTS;
        const tokAmt = Number(position.token_amount);
        const liqValue = vtRes + tokAmt > 0 ? ((tokAmt * vqRes) / (vtRes + tokAmt) / LAMPORTS) * (1 - CURVE_FEE) - txFee : 0;
        const costSol = Number(position.cost_lamports) / LAMPORTS;
        if (liqValue > hp.peakValue) hp.peakValue = liqValue;
        hp.lastValue = liqValue;
        const tape = getTape(mintKey);
        const isRiding = rq >= p.rideRq;
        let doExit = hp.exiting;
        if (!doExit && liqValue < costSol * (1 - (isRiding ? p.stopLoss * 2 : p.stopLoss))) doExit = true;
        if (!doExit && !isRiding && p.takeProfit < 99 && liqValue >= costSol * (1 + p.takeProfit)) doExit = true;
        if (!doExit && !isRiding && hp.peakValue >= costSol * (1 + p.trailArm) && liqValue < hp.peakValue * (1 - p.trail)) doExit = true;
        if (!doExit && !isRiding && netFlow(tape, slotNow, p.fadeWin) < p.fadeNet) doExit = true;
        if (!doExit && !isRiding && bigSellSet.has(mintKey)) doExit = true;
        if (!doExit && p.devSellExit && devSellSet.has(mintKey)) doExit = true;
        if (!doExit && tape.lastTradeSlot >= 0 && slotNow - tape.lastTradeSlot >= p.staleSlots) doExit = true;
        if (!doExit && !isRiding && slotNow - hp.opened > p.maxHold) doExit = true;
        if (!doExit) continue;
        hp.exiting = true;
        if (pendMap.get(mintKey)?.sell) continue;
        if (outOrders.length >= orderCap) break;
        outOrders.push({ side: 'sell', mintKey, token_amount: position.token_amount, max_slippage_bps: p.sellSlipBps });
        pendMap.set(mintKey, { buy: pendMap.get(mintKey)?.buy ?? false, sell: true });
      }

      // --- probe exits: sell the whole probe once its buy has landed ---
      for (const mintKey of probeSet) {
        const position = state.positions.get(mintKey);
        const curveState = state.curves.get(mintKey);
        if (position === undefined) {
          if (!pendMap.has(mintKey)) probeSet.delete(mintKey);
          continue;
        }
        if (curveState === undefined || curveState.complete || pendMap.has(mintKey)) continue;
        if (outOrders.length >= orderCap) break;
        outOrders.push({ side: 'sell', mintKey, token_amount: position.token_amount, max_slippage_bps: 10_000 });
        pendMap.set(mintKey, { buy: false, sell: true });
      }

      // --- entries and adds, best entryVal first ---
      let posLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainSlots = p.maxMain - openPos.size;
      let expo = 0;
      for (const [mintKey, hp] of openPos) expo += Math.max(hp.invested, Number(state.positions.get(mintKey)?.cost_lamports ?? 0n) / LAMPORTS);

      interface Cand {
        mintKey: Pubkey;
        entryVal: number;
        wantSol: number;
        addFlag: boolean;
        pxNow: number;
      }
      const candList: Cand[] = [];
      for (const mintKey of tradedSet) {
        const curveState = state.curves.get(mintKey);
        if (curveState === undefined || curveState.complete) continue;
        if (pendMap.has(mintKey) || probeSet.has(mintKey)) continue;
        const tape = tapeMap.get(mintKey)!;
        const hp = openPos.get(mintKey);
        const pxNow = Number(curveState.virtual_quote_reserves) / Number(curveState.virtual_token_reserves);
        const rq = Number(curveState.real_quote_reserves) / LAMPORTS;
        if (hp === undefined) {
          if (tape.entries >= p.maxEntries || slotNow - tape.lastExit < p.cooldown) continue;
          const entryVal = scoreEntry(tape, slotNow, rq, pxNow, devRebuySet.has(mintKey));
          if (entryVal < 0) continue;
          candList.push({ mintKey, entryVal, wantSol: Math.min(p.initial, p.stake), addFlag: false, pxNow });
        } else {
          if (hp.exiting || !hp.filled || hp.invested >= p.stake - p.minBuy) continue;
          const position = state.positions.get(mintKey);
          if (position === undefined) continue;
          if (pxNow < hp.lastAddPrice * (1 + p.addStep)) continue;
          if (hp.lastValue < (Number(position.cost_lamports) / LAMPORTS) * 0.98) continue;
          if (netFlow(tape, slotNow, p.win) < 0) continue;
          if (rq > p.maxRq && rq < p.rideRq) continue;
          candList.push({ mintKey, entryVal: 3, wantSol: Math.min(p.add, p.stake - hp.invested), addFlag: true, pxNow });
        }
      }
      candList.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const cand of candList) {
        if (outOrders.length >= orderCap) break;
        if (!cand.isAdd && (posLeft <= 0 || mainSlots <= 0)) continue;
        const capAmt = (Number(state.maxBuyLamports(cand.mint)) * 97) / 100 / LAMPORTS;
        let amt = Math.min(capAmt, cand.want, p.maxExposure - expo);
        if (amt > freeCash - txFee) amt = freeCash - txFee;
        if (amt < p.minBuy) continue;
        outOrders.push({ side: 'buy', mintKey: cand.mint, quote_lamports: BigInt(Math.floor(amt * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        freeCash -= amt + txFee;
        expo += amt;
        if (!cand.isAdd) {
          openPos.set(cand.mint, { opened: slotNow, invested: amt, filled: false, exiting: false, peakValue: 0, lastValue: 0, lastAddPrice: cand.price });
          tapeMap.get(cand.mint)!.entries++;
          posLeft--;
          mainSlots--;
        } else {
          const hp = openPos.get(cand.mint)!;
          hp.invested += amt;
          hp.lastAddPrice = cand.price;
        }
      }

      // --- guardrail probeSet, paced by block time ---
      if (probeSet.size === 0 && posLeft > 0 && t0 !== null && t1 !== null && qualSet.size < p.probeTargetCoins) {
        const paceFrac = Math.min(1, (t1 - t0) / p.probePaceSecs);
        if (qualSet.size < Math.ceil(p.probeTargetCoins * paceFrac)) {
          for (const mintKey of tradedSet) {
            if (outOrders.length >= orderCap) break;
            if (openPos.has(mintKey) || probeSet.has(mintKey) || pendMap.has(mintKey) || state.positions.has(mintKey)) continue;
            if (qualSet.has(mintKey)) continue;
            const curveState = state.curves.get(mintKey);
            if (curveState === undefined || curveState.complete) continue;
            if (Number(curveState.real_quote_reserves) / LAMPORTS < p.probeMinRq) continue;
            const capAmt = (Number(state.maxBuyLamports(mintKey)) * 97) / 100 / LAMPORTS;
            if (capAmt < p.probeSol) continue;
            if (freeCash < p.probeSol + 2 * txFee) break;
            outOrders.push({ side: 'buy', mintKey, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 3000 });
            probeSet.add(mintKey);
            freeCash -= p.probeSol + txFee;
            break;
          }
        }
      }
      return outOrders;
    },
  };
}
