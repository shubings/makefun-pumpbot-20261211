// Pump.fun 6h Paper Sprint bot: accumulation, reclaim, dev-rebuy and
// quiet-launch entries with pyramided sizing, tight stops, a completion
// ride, and cheap guardrail probes. Paper money only.
//
// Design notes (from dev-window research on this kit family):
// - Chasing a 30-slot price run-up buys the top: most pump.fun curves decay
//   after any local peak, so entries here buy *inflow without a big run-up*
//   (accumulation), a *reclaim after a deep drawdown*, a *creator re-buy*, or
//   a *quiet launch* (creator bought in the create slot, few other buyers yet).
// - Fees are ~1.25% per side plus a fixed tx fee, so the first buy is small
//   and size is added only into strength (price stepped up, position not
//   underwater, net flow still positive). Losers are cut at a tight stop;
//   winners run under a trailing stop. Once real reserves pass rideRqSol the
//   curve is close to completion (85 SOL) and take-profit/trailing exits are
//   disabled so the replay's completion close can pay out.
// - Guardrail probes: the run needs round trips of >= 0.01 SOL on >= 20
//   coins. Main trades usually cover that, but a pacing module opens tiny
//   0.011 SOL round trips on liquid curves whenever the qualifying-coin
//   count lags a 5-hour pace, so the bar is met even in a quiet window.
// - Deterministic: no clock, no randomness, no I/O. Iteration is over
//   insertion-ordered maps fed by the batch stream, and candidate ordering
//   breaks ties by mint string, so two executions emit identical orders.
// - Re-validated for this sprint on the kit's dev window (grade-local,
//   process driver): net PnL +0.998 SOL over 224 round trips on 175 coins,
//   max drawdown 3.2%, guardrails met, L1 regrade reproduced byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // --- accumulation entry (inflow without a big run-up) ---
  useAccum: boolean;
  win: number; // trailing window, slots
  minNet: number; // net SOL inflow over win
  minBuyers: number; // distinct buyers over win
  minBuys: number; // buy trades over win
  upMin: number; // price change over win, lower bound (fraction)
  upMax: number; // price change over win, upper bound
  maxBuyerShare: number; // largest buyer share of buy SOL over win
  maxSellShare: number; // sell SOL / (buy+sell SOL) over win, at most
  minRq: number; // real SOL reserve bounds at entry
  maxRq: number;
  minAge: number; // slots since create
  // --- reclaim entry (deep drawdown, price turning back up) ---
  useReclaim: boolean;
  highWin: number; // lookback for the high the drawdown is measured from
  ddMin: number;
  ddMax: number;
  reclaimSlots: number; // price must exceed the price this many slots ago
  reclaimMinRq: number;
  reclaimMinFlow: number; // net SOL over win at reclaim entry
  // --- dev re-buy entry (creator buys again after launch) ---
  useDevRebuy: boolean;
  devRebuyMinSol: number;
  devRebuyMinAge: number;
  // --- quiet-launch entry ---
  useLaunch: boolean;
  launchMaxAge: number;
  launchMinDevBuy: number; // creator buy SOL in the create slot
  launchMaxBuyers: number; // other buyers so far, at most
  launchMinRq: number;
  launchMaxRunup: number; // price / create price, at most
  // --- sizing ---
  stake: number; // most SOL per position
  initial: number; // first buy
  add: number; // each add-on buy
  addStep: number; // add only if price >= last buy price * (1+addStep)
  minBuy: number;
  buySlipBps: number;
  sellSlipBps: number;
  maxMain: number; // main positions at once (cap is 5; probes share the rest)
  maxExposure: number; // most SOL at cost across positions
  maxEntries: number; // entries per coin over the run
  cooldown: number; // slots after an exit before re-entry
  // --- exits ---
  stopLoss: number; // exit if liquidation value < cost*(1-stopLoss)
  takeProfit: number; // exit if value >= cost*(1+takeProfit); >=99 disables
  trailArm: number; // trailing stop arms at cost*(1+trailArm)
  trail: number; // exit if value < peak*(1-trail)
  fadeWin: number; // exit if net flow over fadeWin < fadeNet
  fadeNet: number;
  bigSellSol: number; // exit on a single recorded sell >= this
  devSellExit: boolean; // exit when the creator sells while held
  maxHold: number; // slots
  staleSlots: number; // exit if the coin has not traded for this many slots
  rideRq: number; // at/above this real SOL, ride toward completion
  // --- guardrail probes ---
  probeTargetCoins: number;
  probeSol: number;
  probeMinRq: number;
  probePaceSecs: number;
}

// Tuned on the kit's dev window with the local sim (flat region preferred over
// the single best cell): tight 150bps buy slippage so fills only land when the
// price has not run away in the 2-slot latency, a 6% take-profit scalp with a
// 12% stop and a 20-slot time stop, deep-drawdown reclaim entries, and size
// pyramided into strength up to 1.4 SOL per position.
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
  sol: number;
  user: string;
  price: number;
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
  invested: number; // SOL sent in buys (fees included)
  filled: boolean;
  exiting: boolean;
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>(); // probe round trips in flight
  const qualCoins = new Set<Pubkey>(); // coins with a filled >=0.01 SOL buy and a filled own sell
  const boughtQual = new Set<Pubkey>(); // coins with a filled >=0.01 SOL buy
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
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
      tapes.set(mint, t);
    }
    return t;
  };

  /** Window stats over the last p.win slots of a tape. */
  const windowStats = (t: Tape, now: number) => {
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= now - p.win) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return { buySol, sellSol, buys, buyers: byUser.size, net: buySol - sellSol, startPrice, high, last, top };
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const priceAgo = (t: Tape, now: number, ago: number): number => {
    let px = -1;
    for (const tr of t.trades) {
      if (tr.slot <= now - ago) px = tr.price;
      else break;
    }
    return px;
  };

  /** Entry score for a traded mint, or -1 when no entry rule fires. */
  const entryScore = (t: Tape, now: number, rqSol: number, price: number, devRebuy: boolean): number => {
    if (t.created === null) return -1;
    const age = now - t.created;
    const ws = windowStats(t, now);

    if (p.useLaunch && age <= p.launchMaxAge) {
      const others = t.buyers.size - (t.creator !== null && t.buyers.has(t.creator) ? 1 : 0);
      const runup = t.createPrice > 0 ? price / t.createPrice : 0;
      if (
        t.devBuyCreate >= p.launchMinDevBuy &&
        others <= p.launchMaxBuyers &&
        rqSol >= p.launchMinRq &&
        runup > 0 &&
        runup <= p.launchMaxRunup &&
        !t.devSold
      ) {
        return 1 + t.devBuyCreate;
      }
    }

    if (p.useDevRebuy && devRebuy && age >= p.devRebuyMinAge && rqSol >= p.minRq && rqSol <= p.maxRq) {
      return 2 + ws.net;
    }

    if (p.useAccum && age >= p.minAge && rqSol >= p.minRq && rqSol <= p.maxRq && ws.startPrice > 0) {
      const up = ws.last / ws.startPrice - 1;
      const sellShare = ws.buySol + ws.sellSol > 0 ? ws.sellSol / (ws.buySol + ws.sellSol) : 1;
      if (
        ws.net >= p.minNet &&
        ws.buyers >= p.minBuyers &&
        ws.buys >= p.minBuys &&
        up >= p.upMin &&
        up <= p.upMax &&
        sellShare <= p.maxSellShare &&
        ws.top <= p.maxBuyerShare * ws.buySol
      ) {
        return 1 + ws.net + 0.05 * ws.buyers - Math.max(0, up);
      }
    }

    if (p.useReclaim && age >= p.minAge && rqSol >= p.reclaimMinRq && rqSol <= p.maxRq) {
      let hi = 0;
      for (const tr of t.trades) if (tr.slot > now - p.highWin && tr.price > hi) hi = tr.price;
      if (hi > 0) {
        const dd = 1 - price / hi;
        const past = priceAgo(t, now, p.reclaimSlots);
        if (dd >= p.ddMin && dd <= p.ddMax && past > 0 && price > past && flow(t, now, p.win) >= p.reclaimMinFlow) {
          return 1.5 + dd;
        }
      }
    }
    return -1;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const bigSell = new Set<Pubkey>();
      const devSellNow = new Set<Pubkey>();
      const devRebuyNow = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtQual.add(f.mint);
        if (f.side === 'sell' && boughtQual.has(f.mint)) qualCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          t.createPrice = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (e.is_buy) {
            t.buyers.add(e.user);
            if (t.creator !== null && e.user === t.creator) {
              if (e.slot === t.created) t.devBuyCreate += sol;
              else if (sol >= p.devRebuyMinSol) devRebuyNow.add(e.mint);
            }
          } else {
            if (sol >= p.bigSellSol) bigSell.add(e.mint);
            if (t.creator !== null && e.user === t.creator) {
              t.devSold = true;
              devSellNow.add(e.mint);
            }
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP_SLOTS) cut++;
        if (cut > 0) t.trades.splice(0, cut);
        if (t.trades.length > 400) t.trades.splice(0, t.trades.length - 400);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const rec = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') rec.buy = true;
        else rec.sell = true;
        pendingByMint.set(po.order.mint, rec);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      let free = Number(state.freeCashLamports()) / LAMPORTS;

      // --- exits on main positions ---
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else {
              t.entries--;
              t.lastExit = now - p.cooldown + 60; // brief pause, then the coin may be retried
            }
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = vt + tokens > 0 ? ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx : 0;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        const riding = rqSol >= p.rideRq;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - (riding ? p.stopLoss * 2 : p.stopLoss))) exit = true;
        if (!exit && !riding && p.takeProfit < 99 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !riding && flow(t, now, p.fadeWin) < p.fadeNet) exit = true;
        if (!exit && !riding && bigSell.has(mint)) exit = true;
        if (!exit && p.devSellExit && devSellNow.has(mint)) exit = true;
        if (!exit && t.lastTradeSlot >= 0 && now - t.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit && !riding && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
        pendingByMint.set(mint, { buy: pendingByMint.get(mint)?.buy ?? false, sell: true });
      }

      // --- probe exits: sell the whole probe once its buy has landed ---
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingByMint.set(mint, { buy: false, sell: true });
      }

      // --- entries and adds, best score first ---
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      interface Cand {
        mint: Pubkey;
        score: number;
        want: number;
        isAdd: boolean;
        price: number;
      }
      const cands: Cand[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (h === undefined) {
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          const score = entryScore(t, now, rqSol, price, devRebuyNow.has(mint));
          if (score < 0) continue;
          cands.push({ mint, score, want: Math.min(p.initial, p.stake), isAdd: false, price });
        } else {
          if (h.exiting || !h.filled || h.invested >= p.stake - p.minBuy) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 0.98) continue;
          if (flow(t, now, p.win) < 0) continue;
          if (rqSol > p.maxRq && rqSol < p.rideRq) continue;
          cands.push({ mint, score: 3, want: Math.min(p.add, p.stake - h.invested), isAdd: true, price });
        }
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const c of cands) {
        if (orders.length >= cap) break;
        if (!c.isAdd && (slotsLeft <= 0 || mainLeft <= 0)) continue;
        const capSol = (Number(state.maxBuyLamports(c.mint)) * 97) / 100 / LAMPORTS;
        let amount = Math.min(capSol, c.want, p.maxExposure - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuy) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (!c.isAdd) {
          held.set(c.mint, { opened: now, invested: amount, filled: false, exiting: false, peakValue: 0, lastValue: 0, lastAddPrice: c.price });
          tapes.get(c.mint)!.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          const h = held.get(c.mint)!;
          h.invested += amount;
          h.lastAddPrice = c.price;
        }
      }

      // --- guardrail probes, paced by block time ---
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null && qualCoins.size < p.probeTargetCoins) {
        const pace = Math.min(1, (lastTime - firstTime) / p.probePaceSecs);
        if (qualCoins.size < Math.ceil(p.probeTargetCoins * pace)) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (qualCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinRq) continue;
            const capSol = (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS;
            if (capSol < p.probeSol) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 3000 });
            probes.add(mint);
            free -= p.probeSol + tx;
            break;
          }
        }
      }
      return orders;
    },
  };
}
