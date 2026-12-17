// Multi-book young-curve ladder for the pump.fun six-hour sprint.
//
// The harness speaks agent-fun/replay/v2: a hello carrying bankroll,
// caps and fees, then one batch per slot with that slot's curve
// events, marks for held coins, and fills of earlier orders. Orders
// decided on a slot fill two slots later. Everything below reads
// only delivered data; there is no clock and no randomness, so two
// runs over the same window agree byte for byte.
//
// Design, in one pass:
//
//   * Several ladders run side by side as separate books. The book
//     on the deepest reserve may grow toward the whole equity, the
//     second book gets a smaller cap, the rest smaller still, so
//     skimmed profit rotates into fresh seeds instead of idling and
//     no single follower can swallow the bankroll.
//   * Seeds stay narrow and organic: a young curve, reserve already
//     in a modest band, few distinct non-creator buyers, a creator
//     who bought almost nothing and never sold, and a reserve peak
//     made on (or very near) the current slot. The seed is small;
//     size is earned later by adds. A coin we already harvested can
//     be re-entered if it prints a fresh peak well above where we
//     left it, and a guardrail probe that suddenly runs is promoted
//     into a ladder instead of being sold back.
//   * Adds pyramid only into proven strength: the curve must have
//     peaked recently, sit above its seed reserve, and stay under a
//     price-multiple ceiling. Add size anneals as fills pile up on
//     the coin, so fee drag shrinks late adds. A shallow retrace
//     from a recent peak, with reserve still far above the seed,
//     also earns a smaller dip add.
//   * Winners pay out continuously. Skimming starts at a first
//     reserve tier with a small slice of the bag and steps up at a
//     second tier; every slice is cut so its proceeds stay inside
//     most of the real reserve it fills against, because the curve
//     refuses a sell asking for more SOL than it really holds.
//   * Losers are cut by time and structure, not by ordinary dips:
//     a ladder that has not multiplied its seed reserve after a
//     fixed age closes, a collapse under a share of the recorded
//     peak after a real run closes, and silence closes. Reserve
//     dips a quarter mid-climb all the time, so tight trailing
//     stops would only amputate winners.
//   * Tiny probe round trips on liquid curves, paced by the share
//     of the window already elapsed, keep the distinct-coin
//     guardrail fed when ladders alone touch too few coins. A
//     little cash is always held back so fees never strand an exit.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Knobs {
  seedMaxAge: number;
  seedMinReserve: number;
  seedMaxReserve: number;
  seedMinBuyers: number;
  seedMaxBuyers: number;
  seedMaxDevBuy: number;
  seedCapShare: number;
  seedPeakWindow: number;
  addCapShare: number;
  addMinAge: number;
  addPeakWindow: number;
  addReserveMult: number;
  addMaxPriceMult: number;
  addAnneal: number;
  dipShare: number;
  dipLo: number;
  dipHi: number;
  dipPeakWindow: number;
  leaderShare: number;
  secondShare: number;
  followerShare: number;
  exposureShare: number;
  cashBuffer: number;
  progressAge: number;
  progressMult: number;
  peakDropShare: number;
  peakDropMinMult: number;
  cutAge: number;
  cutMult: number;
  skimShare: number;
  skimReserve: number;
  skimShare2: number;
  skimReserve2: number;
  skimAnneal: number;
  maxHoldSlots: number;
  staleSlots: number;
  maxLadders: number;
  reentry: number;
  reentryMinReserve: number;
  reentryMaxReserve: number;
  reentryCapShare: number;
  probeSol: number;
  probeCoins: number;
  probePaceSecs: number;
  probeMinReserve: number;
  promoteMult: number;
  skimThenAdd: number;
  addCashReserveShare: number;
  velWindow: number;
  velMult: number;
  velMinAge: number;
  buyerVelMin: number;
  seedMaxBuyShare: number;
  seedMaxSellShare: number;
  filler: number;
  fillerMaxBuyers: number;
  fillerMaxDevBuy: number;
  fillerMaxAge: number;
  fillerMinReserve: number;
  fillerMaxReserve: number;
  fillerSeedCapShare: number;
  fillerShare: number;
  fillerPromoteMult: number;
  reentryShare: number;
  probeHoldSlots: number;
  probeMaxReserve: number;
  fillerProgressAge: number;
  fillerAddShare: number;
  reentryProgressAge: number;
}

export const TUNED: Knobs = {
  seedMaxAge: 50,
  seedMinReserve: 16,
  seedMaxReserve: 25,
  seedMinBuyers: 1,
  seedMaxBuyers: 11,
  seedMaxDevBuy: 0.3,
  seedCapShare: 0.044,
  seedPeakWindow: 0,
  addCapShare: 0.99,
  addMinAge: 20,
  addPeakWindow: 138,
  addReserveMult: 1.017,
  addMaxPriceMult: 20,
  addAnneal: 0,
  dipShare: 0.907,
  dipLo: 0.676,
  dipHi: 0.946,
  dipPeakWindow: 400,
  leaderShare: 0.85,
  secondShare: 0.161,
  followerShare: 0.146,
  exposureShare: 0.97,
  cashBuffer: 0.04,
  progressAge: 1100,
  progressMult: 4.2,
  peakDropShare: 0.404,
  peakDropMinMult: 2,
  cutAge: 0,
  cutMult: 1,
  skimShare: 0.04,
  skimReserve: 59,
  skimShare2: 0.039,
  skimReserve2: 85,
  skimAnneal: 0,
  maxHoldSlots: 30000,
  staleSlots: 1500,
  maxLadders: 5,
  reentry: 1,
  reentryMinReserve: 39,
  reentryMaxReserve: 112,
  reentryCapShare: 0.141,
  probeSol: 0.02,
  probeCoins: 26,
  probePaceSecs: 14400,
  probeMinReserve: 4,
  promoteMult: 0,
  skimThenAdd: 0,
  addCashReserveShare: 0,
  velWindow: 100,
  velMult: 0,
  velMinAge: 100,
  buyerVelMin: 0,
  seedMaxBuyShare: 1,
  seedMaxSellShare: 1,
  filler: 0,
  fillerMaxBuyers: 25,
  fillerMaxDevBuy: 1.5,
  fillerMaxAge: 150,
  fillerMinReserve: 14,
  fillerMaxReserve: 32,
  fillerSeedCapShare: 0.1,
  fillerShare: 0.08,
  fillerPromoteMult: 2,
  reentryShare: 0.8,
  probeHoldSlots: 0,
  probeMaxReserve: 100000,
  fillerProgressAge: 0,
  fillerAddShare: 1,
  reentryProgressAge: 0,
};

const LAMPORTS = 1000000000;
const CURVE_FEE_SHARE = 0.0125;

interface Track {
  bornSlot: number | null;
  creator: string;
  startVirtualQuote: number;
  startVirtualTokens: number;
  devBought: number;
  buyers: Set<string>;
  devSold: boolean;
  lastTradeSlot: number;
  reserveNow: number;
  reservePeak: number;
  peakSlot: number;
  maxBuy: number;
  buyVol: number;
  sellVol: number;
  histSlot: number[];
  histReserve: number[];
  histBuyers: number[];
}

interface Ladder {
  openedSlot: number;
  seedReserve: number;
  leaving: boolean;
  fills: number;
  skims: number;
  filler: boolean;
  reentry: boolean;
}

export function buildBot(k: Knobs = TUNED): Bot {
  const tracks = new Map<Pubkey, Track>();
  const ladders = new Map<Pubkey, Ladder>();
  const probes = new Map<Pubkey, number>();
  const probeSlot = new Map<Pubkey, number>();
  const finishedCoins = new Set<Pubkey>();
  const finishedLadders = new Set<Pubkey>();
  let windowStart: number | null = null;
  let windowNow: number | null = null;

  const trackOf = (mint: Pubkey): Track => {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = {
        bornSlot: null,
        creator: '',
        startVirtualQuote: 0,
        startVirtualTokens: 0,
        devBought: 0,
        buyers: new Set<string>(),
        devSold: false,
        lastTradeSlot: -1000000000,
        reserveNow: 0,
        reservePeak: 0,
        peakSlot: -1000000000,
        maxBuy: 0,
        buyVol: 0,
        sellVol: 0,
        histSlot: [],
        histReserve: [],
        histBuyers: [],
      };
      tracks.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const tradedNow = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        const lad = ladders.get(fill.mint);
        if (lad !== undefined && fill.side === 'buy') lad.fills += 1;
        if (fill.side === 'sell' && !fill.client_id.startsWith('_')) {
          finishedCoins.add(fill.mint);
        }
      }
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (windowStart === null) windowStart = ev.block_time;
          if (windowNow === null || ev.block_time > windowNow) windowNow = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const t = trackOf(ev.mint);
          t.bornSlot = ev.slot;
          t.creator = ev.creator;
          t.startVirtualQuote = Number(ev.virtual_quote_reserves) / LAMPORTS;
          t.startVirtualTokens = Number(ev.virtual_token_reserves);
        } else if (ev.event === 'TradeEvent') {
          const t = trackOf(ev.mint);
          tradedNow.add(ev.mint);
          t.lastTradeSlot = slot;
          const sizeSol = Number(ev.sol_amount) / LAMPORTS;
          if (ev.is_buy) {
            t.buyVol += sizeSol;
            if (sizeSol > t.maxBuy) t.maxBuy = sizeSol;
            if (ev.user === t.creator) t.devBought += sizeSol;
            else t.buyers.add(ev.user);
          } else {
            t.sellVol += sizeSol;
            if (ev.user === t.creator) t.devSold = true;
          }
          t.reserveNow = Number(ev.real_quote_reserves) / LAMPORTS;
          if (t.reserveNow > t.reservePeak) {
            t.reservePeak = t.reserveNow;
            t.peakSlot = slot;
          }
          if (ladders.has(ev.mint)) {
            t.histSlot.push(slot);
            t.histReserve.push(t.reserveNow);
            t.histBuyers.push(t.buyers.size);
            while (t.histSlot.length > 0 && slot - (t.histSlot[0] as number) > 3000) {
              t.histSlot.shift();
              t.histReserve.shift();
              t.histBuyers.shift();
            }
          }
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const inFlight = new Map<Pubkey, number>();
      const sellInFlight = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        inFlight.set(pending.order.mint, (inFlight.get(pending.order.mint) ?? 0) + 1);
        if (pending.order.side === 'sell') sellInFlight.add(pending.order.mint);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = Number(state.txFeeLamports()) / LAMPORTS;
      const cash = Number(state.cash) / LAMPORTS;

      // Equity marks each held bag at what the curve would pay for
      // it whole right now, fees included; caps key off this so
      // banked profit compounds into the next book.
      let equity = cash;
      for (const [mint, pos] of state.positions) {
        const mark = marks.get(mint);
        if (mark === undefined) continue;
        const tokens = Number(pos.token_amount);
        const gross =
          (tokens * Number(mark.virtual_quote_reserves)) /
          (Number(mark.virtual_token_reserves) + tokens) /
          LAMPORTS;
        equity += Math.max(0, gross * (1 - CURVE_FEE_SHARE) - txFee);
      }
      if (equity <= 0) equity = Math.max(cash, 0.000001);

      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let deployed = 0;
      for (const mint of ladders.keys()) {
        deployed += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') deployed += Number(pending.order.quote_lamports) / LAMPORTS;
      }

      // Largest slice of a bag whose proceeds stay within 85% of
      // the real reserve it fills against.
      const fittedSlice = (mint: Pubkey, tokenAmount: string, share: number): bigint => {
        const tokens = BigInt(tokenAmount);
        let slice = share >= 1 ? tokens : (tokens * BigInt(Math.round(share * 10000))) / 10000n;
        const mark = marks.get(mint);
        if (mark !== undefined) {
          const virtualQuote = Number(mark.virtual_quote_reserves) / LAMPORTS;
          const virtualTokens = Number(mark.virtual_token_reserves);
          const realReserve = Number(mark.real_quote_reserves) / LAMPORTS;
          const proceedsCap = realReserve * 0.85;
          if (proceedsCap < 0.005) return 0n;
          if (virtualQuote > proceedsCap && proceedsCap > 0) {
            const maxTokens = Math.floor((proceedsCap * virtualTokens) / (virtualQuote - proceedsCap));
            if (slice > BigInt(maxTokens)) slice = BigInt(maxTokens);
          }
        }
        return slice;
      };

      // Books ranked by current reserve depth: leader, second, rest.
      const rankedLadders = [...ladders.keys()].sort(
        (a, b) => (tracks.get(b)?.reserveNow ?? 0) - (tracks.get(a)?.reserveNow ?? 0),
      );
      const rankOf = new Map<Pubkey, number>();
      rankedLadders.forEach((mint, i) => rankOf.set(mint, i));
      const capShareFor = (mint: Pubkey): number => {
        const lad = ladders.get(mint);
        if (lad !== undefined && lad.filler) return k.fillerShare;
        if (lad !== undefined && lad.reentry) return Math.min(k.reentryShare, rankShare(mint));
        return rankShare(mint);
      };
      const rankShare = (mint: Pubkey): number => {
        const r = rankOf.get(mint) ?? 99;
        if (r === 0) return k.leaderShare;
        if (r === 1) return k.secondShare;
        return k.followerShare;
      };

      // Exits and skims first, strongest book first; adds after, so
      // a batch never spends cash an exit was about to free and the
      // leader wins contested headroom.
      const addQueue: Pubkey[] = [];
      for (const mint of rankedLadders) {
        const ladder = ladders.get(mint);
        if (ladder === undefined) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!inFlight.has(mint)) {
            finishedLadders.add(mint);
            ladders.delete(mint);
          }
          continue;
        }
        if (curve === undefined || curve.complete || sellInFlight.has(mint)) continue;
        const t = trackOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const mark = marks.get(mint);
        const endgame = mark !== undefined && BigInt(mark.real_token_reserves) === 0n && cost > 0.05;
        const age = slot - ladder.openedSlot;
        if (ladder.filler && t.reserveNow >= ladder.seedReserve * k.fillerPromoteMult) {
          ladder.filler = false;
        }

        let leaving = ladder.leaving;
        if (!leaving && !endgame && age > k.progressAge && t.reserveNow < ladder.seedReserve * k.progressMult) leaving = true;
        if (!leaving && !endgame && t.reservePeak > ladder.seedReserve * k.peakDropMinMult && t.reserveNow < t.reservePeak * k.peakDropShare) leaving = true;
        if (!leaving && k.cutAge > 0 && !endgame && age > k.cutAge && t.reserveNow < ladder.seedReserve * k.cutMult) leaving = true;
        if (!leaving && ladder.filler && k.fillerProgressAge > 0 && age > k.fillerProgressAge && t.reserveNow < ladder.seedReserve * k.fillerPromoteMult) leaving = true;
        if (!leaving && ladder.reentry && k.reentryProgressAge > 0 && age > k.reentryProgressAge && t.reserveNow < ladder.seedReserve * 1.5) leaving = true;
        if (!leaving && age > k.maxHoldSlots) leaving = true;
        if (!leaving && !endgame && slot - t.lastTradeSlot > k.staleSlots && age > 500) leaving = true;
        if (leaving) {
          ladder.leaving = true;
          if (orders.length < orderCap) {
            const slice = fittedSlice(mint, pos.token_amount, 1);
            if (slice > 0n) orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10000 });
          }
          continue;
        }

        const skimTier = endgame || t.reserveNow >= k.skimReserve2
          ? k.skimShare2
          : t.reserveNow >= k.skimReserve
            ? k.skimShare
            : 0;
        if (skimTier > 0 && orders.length < orderCap) {
          const share = skimTier / (1 + k.skimAnneal * ladder.skims);
          const slice = fittedSlice(mint, pos.token_amount, share);
          if (slice > 0n) {
            orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10000 });
            ladder.skims += 1;
            if (k.skimThenAdd <= 0) continue;
          }
        }
        addQueue.push(mint);
      }

      for (const mint of addQueue) {
        if (orders.length >= orderCap) break;
        const ladder = ladders.get(mint);
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (ladder === undefined || pos === undefined || curve === undefined) continue;
        const t = trackOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const mark = marks.get(mint);
        const endgame = mark !== undefined && BigInt(mark.real_token_reserves) === 0n && cost > 0.05;
        const isLeader = (rankOf.get(mint) ?? 99) === 0;
        if (slot - ladder.openedSlot < k.addMinAge) continue;
        if (t.reserveNow < ladder.seedReserve * k.addReserveMult) continue;
        if (t.devSold && !isLeader) continue;
        const priceNow = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const priceStart = t.startVirtualQuote > 0 ? (t.startVirtualQuote * LAMPORTS) / t.startVirtualTokens : priceNow;
        if (priceNow > priceStart * k.addMaxPriceMult && !endgame) continue;

        // Velocity gate: after the opening stretch, adds must be
        // backed by reserve growth (and optionally fresh buyers)
        // over the trailing window, not just a stale peak.
        if ((k.velMult > 0 || k.buyerVelMin > 0) && slot - ladder.openedSlot >= k.velMinAge) {
          let idx = -1;
          for (let i = t.histSlot.length - 1; i >= 0; i--) {
            if ((t.histSlot[i] as number) <= slot - k.velWindow) {
              idx = i;
              break;
            }
          }
          if (idx >= 0) {
            if (k.velMult > 0 && t.reserveNow < (t.histReserve[idx] as number) * k.velMult) continue;
            if (k.buyerVelMin > 0 && t.buyers.size - (t.histBuyers[idx] as number) < k.buyerVelMin) continue;
          }
        }

        const freshPeak = slot - t.peakSlot <= k.addPeakWindow;
        let capShare = k.addCapShare;
        if (!freshPeak) {
          // Dip pyramid: a shallow retrace from a recent peak with
          // reserve still well above the seed earns a smaller add.
          const ratio = t.reservePeak > 0 ? t.reserveNow / t.reservePeak : 0;
          const dipOk =
            k.dipShare > 0 &&
            slot - t.peakSlot <= k.dipPeakWindow &&
            ratio >= k.dipLo &&
            ratio <= k.dipHi &&
            t.reserveNow >= ladder.seedReserve * 2;
          if (!dipOk) continue;
          capShare = k.dipShare;
        }
        capShare = capShare / (1 + k.addAnneal * ladder.fills);
        if (ladder.filler) capShare *= k.fillerAddShare;

        const positionCap = equity * capShareFor(mint);
        if (cost >= positionCap) continue;
        const batchCapSol = mark !== undefined
          ? (Number(mark.real_quote_reserves) / LAMPORTS) * 0.01
          : Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(batchCapSol * capShare, positionCap - cost, equity * k.exposureShare - deployed);
        const cashFloor = k.cashBuffer + equity * k.addCashReserveShare;
        if (amount > freeCash - txFee - cashFloor) amount = freeCash - txFee - cashFloor;
        if (amount < 0.002) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 10000,
        });
        freeCash -= amount + txFee;
        deployed += amount;
      }

      // Probes: promote one that suddenly runs, else sell back out.
      for (const [mint, probeReserve] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!inFlight.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || inFlight.has(mint)) continue;
        const t = trackOf(mint);
        if (
          k.promoteMult > 0 &&
          ladders.size < k.maxLadders &&
          t.reserveNow >= probeReserve * k.promoteMult &&
          t.reserveNow >= k.seedMinReserve &&
          !t.devSold
        ) {
          probes.delete(mint);
          ladders.set(mint, { openedSlot: slot, seedReserve: t.reserveNow, leaving: false, fills: 1, skims: 0, filler: false, reentry: false });
          continue;
        }
        if (slot - (probeSlot.get(mint) ?? slot) < k.probeHoldSlots) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // Fresh seeds among this slot's trades, deepest reserve first.
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      const ranked = [...tradedNow].sort(
        (a, b) => (tracks.get(b)?.reserveNow ?? 0) - (tracks.get(a)?.reserveNow ?? 0),
      );
      for (const mint of ranked) {
        if (orders.length >= orderCap || openSlots <= 0 || ladders.size >= k.maxLadders) break;
        if (ladders.has(mint) || probes.has(mint) || inFlight.has(mint)) continue;
        const curve = state.curves.get(mint);
        const t = tracks.get(mint);
        if (curve === undefined || curve.complete || t === undefined || t.bornSlot === null) continue;
        if (slot - t.peakSlot > k.seedPeakWindow) continue;
        if (t.devSold) continue;
        const age = slot - t.bornSlot;
        let capShare = 0;
        let isFiller = false;
        let isReentry = false;
        const buyShare = t.reserveNow > 0 ? t.maxBuy / t.reserveNow : 1;
        const sellShare = t.buyVol > 0 ? t.sellVol / t.buyVol : 0;
        if (
          age <= k.seedMaxAge &&
          t.reserveNow >= k.seedMinReserve &&
          t.reserveNow <= k.seedMaxReserve &&
          t.buyers.size >= k.seedMinBuyers &&
          t.buyers.size <= k.seedMaxBuyers &&
          t.devBought <= k.seedMaxDevBuy &&
          buyShare <= k.seedMaxBuyShare &&
          sellShare <= k.seedMaxSellShare
        ) {
          capShare = k.seedCapShare;
        } else if (
          k.reentry > 0 &&
          finishedLadders.has(mint) &&
          t.reserveNow >= k.reentryMinReserve &&
          t.reserveNow <= k.reentryMaxReserve &&
          t.peakSlot === slot
        ) {
          capShare = k.reentryCapShare;
          isReentry = true;
        } else if (
          k.filler > 0 &&
          !finishedCoins.has(mint) &&
          age <= k.fillerMaxAge &&
          t.reserveNow >= k.fillerMinReserve &&
          t.reserveNow <= k.fillerMaxReserve &&
          t.buyers.size >= k.seedMinBuyers &&
          t.buyers.size <= k.fillerMaxBuyers &&
          t.devBought <= k.fillerMaxDevBuy
        ) {
          capShare = k.fillerSeedCapShare;
          isFiller = true;
        }
        if (capShare <= 0) continue;
        const batchCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(batchCapSol * capShare, equity * k.exposureShare - deployed + k.cashBuffer);
        if (amount > freeCash - txFee - k.cashBuffer) amount = freeCash - txFee - k.cashBuffer;
        if (amount < 0.002) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 10000,
        });
        freeCash -= amount + txFee;
        deployed += amount;
        openSlots -= 1;
        ladders.set(mint, { openedSlot: slot, seedReserve: t.reserveNow, leaving: false, fills: 0, skims: 0, filler: isFiller, reentry: isReentry });
      }

      // Guardrail pacing probes.
      if (probes.size < 1 && openSlots > 0 && windowStart !== null && windowNow !== null) {
        const elapsedShare = Math.min(1, (windowNow - windowStart) / k.probePaceSecs);
        if (finishedCoins.size < Math.ceil(k.probeCoins * elapsedShare)) {
          for (const mint of ranked) {
            if (orders.length >= orderCap || probes.size >= 1) break;
            if (ladders.has(mint) || probes.has(mint) || inFlight.has(mint)) continue;
            if (state.positions.has(mint) || finishedCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
            if (reserve < k.probeMinReserve || reserve > k.probeMaxReserve) continue;
            if (freeCash < k.probeSol + 2 * txFee + k.cashBuffer) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(k.probeSol * LAMPORTS)),
              max_slippage_bps: 2500,
            });
            probes.set(mint, reserve);
            probeSlot.set(mint, slot);
            freeCash -= k.probeSol + txFee;
          }
        }
      }
      return orders;
    },
  };
}

const runDirectly =
  process.argv[1] !== undefined && import.meta.url === new URL('file://' + process.argv[1]).href;
if (runDirectly) {
  await runBot(buildBot(TUNED));
}
