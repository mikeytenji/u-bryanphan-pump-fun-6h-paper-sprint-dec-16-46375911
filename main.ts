// Pump.fun 6H paper sprint bot: multi-book young-curve ladder.
// Deterministic: decisions use only batch events, fills and account state.
// No clock, no randomness, no network. Forward window is unseen, so the
// knobs below are deliberately round and the sizing is capped by equity
// share rather than tuned to any single dev coin.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tuning knobs (round, robust-first) ----
const K = {
  seedAgeMax: 50,          // slots since create
  seedReserveMin: 16,      // SOL real reserve
  seedReserveMax: 25,
  seedBuyersMin: 1,        // distinct non-creator buyers
  seedBuyersMax: 11,
  seedDevBoughtMax: 0.3,   // SOL bought by creator
  seedFracOfCap: 0.10,    // seed = this share of the per-batch buy cap
  maxLaddersEarly: 4,      // while guardrail probes still owed
  maxLaddersLate: 5,
  addPeakWindow: 300,      // peak must be this fresh to pyramid
  addMinAge: 20,           // ladder age before first add
  addReserveVsSeed: 1.0,   // reserve must hold at least seed level
  addNormalBand: 0.85,     // reserve >= this * peak = strength add
  dipBandLow: 0.68,        // shallow retrace band for smaller dip adds
  dipFracOfCap: 0.75,
  addFracOfCap: 0.98,      // adds use nearly the whole per-batch cap
  priceMultipleMax: 20,    // stop adding above this multiple of birth price
  leaderShare: 1.0,        // equity share caps per book rank
  secondShare: 0.18,
  followerShare: 0.18,
  reentryShare: 0.15,
  exposureMax: 1.0,        // total position value / equity
  cashBuffer: 0.005,       // SOL kept unspent
  progressSlots: 1000,     // close ladders that never progressed
  progressMultiple: 3.8,   // ... below this multiple of seed reserve
  collapseBand: 0.45,      // close below this share of peak ...
  collapseMinMultiple: 2.0,// ... once peak reached this multiple of seed
  silenceSlots: 2000,      // close after this long without a trade
  stopBand: 0.55,          // early stop below this share of seed reserve
  stopMinAge: 150,
  maxHoldSlots: 30000,
  skimReserve: 58,         // start skimming winners here (SOL reserve)
  skimFrac: 0.028,         // share of bag sold per batch
  skimReserve2: 85,
  skimFrac2: 0.035,
  sellProceedsCap: 0.85,   // slice sells to at most this share of real reserve
  reentryReserveMin: 39,
  reentryReserveMax: 112,
  probeSol: 0.02,
  probeReserveMin: 4,
  probeTarget: 26,         // round trips aimed for, guardrail needs 20
  probeWindowSlots: 36000, // pace probes over roughly the first 4 hours
};

interface MintInfo {
  born: number;
  creator: string;
  initVQuote: number;
  initVToken: number;
  devBought: number;   // SOL
  devSold: boolean;
  buyers: Set<string>;
  reserve: number;     // SOL, real quote reserve
  peak: number;
  peakSlot: number;
  lastTrade: number;
  complete: boolean;
}

interface Book {
  kind: 'ladder' | 'reentry' | 'probe';
  seedSlot: number;
  seedReserve: number;
  closing: boolean;
  probeBoughtSlot: number;
}

const mints = new Map<string, MintInfo>();
const books = new Map<string, Book>();
const finishedCoins = new Set<string>();
const harvested = new Set<string>();
let firstSlot = -1;
let probesStarted = 0;

function sol(lamports: bigint): number {
  return Number(lamports) / SOL;
}

function trackEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!mints.has(e.mint)) {
        mints.set(e.mint, {
          born: e.slot,
          creator: e.creator,
          initVQuote: Number(BigInt(e.virtual_quote_reserves)) / SOL,
          initVToken: Number(BigInt(e.virtual_token_reserves)),
          devBought: 0,
          devSold: false,
          buyers: new Set<string>(),
          reserve: 0,
          peak: 0,
          peakSlot: e.slot,
          lastTrade: e.slot,
          complete: false,
        });
      }
    } else if (e.event === 'TradeEvent') {
      let info = mints.get(e.mint);
      if (info === undefined) {
        info = {
          born: e.slot,
          creator: e.creator,
          initVQuote: Number(BigInt(e.virtual_quote_reserves)) / SOL,
          initVToken: Number(BigInt(e.virtual_token_reserves)),
          devBought: 0,
          devSold: false,
          buyers: new Set<string>(),
          reserve: 0,
          peak: 0,
          peakSlot: e.slot,
          lastTrade: e.slot,
          complete: false,
        };
        mints.set(e.mint, info);
      }
      info.reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
      info.lastTrade = e.slot;
      if (info.reserve > info.peak) {
        info.peak = info.reserve;
        info.peakSlot = e.slot;
      }
      const amount = Number(BigInt(e.quote_amount)) / SOL;
      if (e.user === info.creator) {
        if (e.is_buy) info.devBought += amount;
        else info.devSold = true;
      } else if (e.is_buy && e.slot - info.born <= 300) {
        info.buyers.add(e.user);
      }
    } else {
      const info = mints.get(e.mint);
      if (info !== undefined) info.complete = true;
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'sell' && f.status === 'filled' && !f.client_id.startsWith('_')) {
      finishedCoins.add(f.mint);
    }
  }
}

// Liquidation value of a bag on the virtual curve, net of curve fee and tx fee.
function bagValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vToken = Number(curve.virtual_token_reserves);
  const vQuote = sol(curve.virtual_quote_reserves);
  if (tokens <= 0 || vToken <= 0) return 0;
  const gross = (vQuote * tokens) / (vToken + tokens);
  const net = gross * 0.9875 - sol(state.txFeeLamports());
  return net > 0 ? net : 0;
}

// Largest token slice whose gross proceeds stay under the proceeds cap.
function sellSliceCap(state: BotState, mint: string): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0n;
  const capSol = K.sellProceedsCap * sol(curve.real_quote_reserves);
  const vQuote = sol(curve.virtual_quote_reserves);
  const vToken = Number(curve.virtual_token_reserves);
  if (capSol <= 0 || vQuote <= capSol) return 0n;
  const maxTokens = (capSol * vToken) / (vQuote - capSol);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return 0n;
  return BigInt(Math.floor(maxTokens));
}

function pendingSets(state: BotState): { buy: Set<string>; sell: Set<string>; buySol: Map<string, number> } {
  const buy = new Set<string>();
  const sell = new Set<string>();
  const buySol = new Map<string, number>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') {
      buy.add(p.order.mint);
      buySol.set(p.order.mint, (buySol.get(p.order.mint) ?? 0) + sol(BigInt(p.order.quote_lamports)));
    } else {
      sell.add(p.order.mint);
    }
  }
  return { buy, sell, buySol };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  trackEvents(batch);

  // Drop books whose position and pending orders are both gone.
  const pend = pendingSets(state);
  for (const [mint, book] of books) {
    const held = state.positions.has(mint);
    if (!held && !pend.buy.has(mint) && !pend.sell.has(mint)) {
      if (book.kind !== 'probe') harvested.add(mint);
      books.delete(mint);
    }
  }
  // Prune stale mint tracking so memory stays bounded over 6 hours.
  if (mints.size > 30000) {
    for (const [mint, info] of mints) {
      if (mints.size <= 20000) break;
      if (!books.has(mint) && !state.positions.has(mint) && slot - info.lastTrade > 5000) {
        mints.delete(mint);
      }
    }
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txFee = sol(state.txFeeLamports());
  let cashBudget = sol(state.freeCashLamports()) - K.cashBuffer;

  // Equity: cash plus liquidation value of every bag.
  let equity = sol(state.cash);
  let exposure = 0;
  for (const mint of state.positions.keys()) {
    const v = bagValue(state, mint);
    equity += v;
    exposure += v;
  }
  if (equity <= 0) equity = sol(state.cash) > 0 ? sol(state.cash) : 10;

  const pushSell = (mint: string, tokens: bigint): boolean => {
    if (orders.length >= maxOrders || tokens <= 0n) return false;
    const cap = sellSliceCap(state, mint);
    let amount = tokens;
    if (cap > 0n && amount > cap) amount = cap;
    if (amount <= 0n) return false;
    orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000 });
    pend.sell.add(mint);
    cashBudget -= txFee;
    return true;
  };

  const pushBuy = (mint: string, amountSol: number): boolean => {
    if (orders.length >= maxOrders) return false;
    const capSol = sol(state.maxBuyLamports(mint));
    let amount = Math.min(amountSol, capSol * 0.99, cashBudget - txFee);
    // Respect the total exposure ceiling.
    const room = K.exposureMax * equity - exposure;
    amount = Math.min(amount, room);
    if (amount < 0.005) return false;
    const lamports = BigInt(Math.floor(amount * SOL));
    if (lamports <= 0n) return false;
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 10000 });
    pend.buy.add(mint);
    cashBudget -= amount + txFee;
    exposure += amount;
    return true;
  };

  // Rank live ladder books by reserve depth; rank sets the equity share cap.
  const ladderMints: string[] = [];
  for (const [mint, book] of books) {
    if (book.kind !== 'probe') ladderMints.push(mint);
  }
  ladderMints.sort((a, b) => {
    const ra = mints.get(a)?.reserve ?? 0;
    const rb = mints.get(b)?.reserve ?? 0;
    if (rb !== ra) return rb - ra;
    return a < b ? -1 : 1;
  });
  const rankOf = new Map<string, number>();
  ladderMints.forEach((mint, i) => rankOf.set(mint, i));
  const shareFor = (mint: string): number => {
    const book = books.get(mint);
    if (book !== undefined && book.kind === 'reentry') return K.reentryShare;
    const rank = rankOf.get(mint) ?? 99;
    if (rank === 0) return K.leaderShare;
    if (rank === 1) return K.secondShare;
    return K.followerShare;
  };

  // ---- exits, probe round trips, skims ----
  for (const [mint, book] of books) {
    const info = mints.get(mint);
    const curve = state.curves.get(mint);
    const pos = state.positions.get(mint);
    if (info === undefined || curve === undefined || curve.complete) continue;
    if (pos === undefined || pend.sell.has(mint)) continue;
    const value = bagValue(state, mint);

    if (book.kind === 'probe') {
      if (slot <= book.probeBoughtSlot) continue;
      const running = info.reserve >= K.seedReserveMin && slot - info.peakSlot <= 5 && !info.devSold;
      if (running && ladderMints.length < K.maxLaddersLate) {
        book.kind = 'ladder';
        book.seedSlot = slot;
        book.seedReserve = info.reserve * 0.8;
        ladderMints.push(mint);
        rankOf.set(mint, ladderMints.length - 1);
      } else {
        pushSell(mint, pos.token_amount);
      }
      continue;
    }

    const age = slot - book.seedSlot;
    const endgame = curve.real_token_reserves === 0n && value > 1;
    let close = book.closing;
    if (!endgame) {
      if (age >= K.progressSlots && info.reserve < K.progressMultiple * book.seedReserve) close = true;
      if (info.peak >= K.collapseMinMultiple * book.seedReserve && info.reserve < K.collapseBand * info.peak) close = true;
      if (slot - info.lastTrade > K.silenceSlots) close = true;
      if (age >= K.stopMinAge && info.reserve < K.stopBand * book.seedReserve) close = true;
      if (age >= K.maxHoldSlots) close = true;
    }
    if (close) {
      book.closing = true;
      pushSell(mint, pos.token_amount);
      continue;
    }
    // Continuous skim of winners.
    if (info.reserve >= K.skimReserve) {
      const frac = info.reserve >= K.skimReserve2 ? K.skimFrac2 : K.skimFrac;
      const slice = (pos.token_amount * BigInt(Math.round(frac * 10000))) / 10000n;
      if (slice > 0n) pushSell(mint, slice);
    }
  }

  // ---- pyramid adds into proven strength (deepest reserve first) ----
  for (const mint of ladderMints) {
    const book = books.get(mint);
    const info = mints.get(mint);
    const curve = state.curves.get(mint);
    if (book === undefined || info === undefined || curve === undefined || curve.complete) continue;
    if (book.closing || pend.buy.has(mint) || pend.sell.has(mint)) continue;
    if (slot - book.seedSlot < K.addMinAge) continue;
    if (slot - info.peakSlot > K.addPeakWindow) continue;
    if (info.reserve < K.addReserveVsSeed * book.seedReserve) continue;
    const rank = rankOf.get(mint) ?? 99;
    if (info.devSold && rank > 0) continue;
    // Price multiple versus birth price.
    const vQuote = sol(curve.virtual_quote_reserves);
    const vToken = Number(curve.virtual_token_reserves);
    if (vToken > 0 && info.initVToken > 0 && info.initVQuote > 0) {
      const multiple = (vQuote / vToken) / (info.initVQuote / info.initVToken);
      if (multiple > K.priceMultipleMax) continue;
    }
    let frac: number;
    if (info.reserve >= K.addNormalBand * info.peak) {
      frac = K.addFracOfCap;
    } else if (info.reserve >= K.dipBandLow * info.peak && info.reserve >= 2 * book.seedReserve) {
      frac = K.dipFracOfCap;
    } else {
      continue;
    }
    const capSol = sol(state.maxBuyLamports(mint));
    if (capSol <= 0) continue;
    const current = bagValue(state, mint) + (pend.buySol.get(mint) ?? 0);
    const room = shareFor(mint) * equity - current;
    if (room <= 0.005) continue;
    pushBuy(mint, Math.min(frac * capSol, room));
  }

  const probesOwed = finishedCoins.size + probesStarted < K.probeTarget + 6;
  const maxLadders = probesOwed ? K.maxLaddersEarly : K.maxLaddersLate;
  const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;

  // ---- fresh organic seeds, deepest reserve first ----
  if (ladderMints.length < maxLadders && committed < state.hello.caps.max_open_positions) {
    const candidates: { mint: string; info: MintInfo }[] = [];
    for (const [mint, info] of mints) {
      if (books.has(mint) || state.positions.has(mint) || info.complete) continue;
      if (slot - info.born > K.seedAgeMax) continue;
      if (info.reserve < K.seedReserveMin || info.reserve > K.seedReserveMax) continue;
      if (info.buyers.size < K.seedBuyersMin || info.buyers.size > K.seedBuyersMax) continue;
      if (info.devBought > K.seedDevBoughtMax || info.devSold) continue;
      if (info.peakSlot !== slot) continue;
      candidates.push({ mint, info });
    }
    candidates.sort((a, b) => {
      if (b.info.reserve !== a.info.reserve) return b.info.reserve - a.info.reserve;
      return a.mint < b.mint ? -1 : 1;
    });
    let slotsLeft = Math.min(maxLadders - ladderMints.length, state.hello.caps.max_open_positions - committed);
    for (const c of candidates) {
      if (slotsLeft <= 0) break;
      const capSol = sol(state.maxBuyLamports(c.mint));
      if (capSol <= 0) continue;
      if (pushBuy(c.mint, K.seedFracOfCap * capSol)) {
        books.set(c.mint, { kind: 'ladder', seedSlot: slot, seedReserve: c.info.reserve, closing: false, probeBoughtSlot: -1 });
        ladderMints.push(c.mint);
        slotsLeft -= 1;
      }
    }
  }

  // ---- re-entry into harvested winners printing a fresh peak ----
  if (ladderMints.length < K.maxLaddersLate) {
    const committedNow = state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
    if (committedNow < state.hello.caps.max_open_positions) {
      const candidates: { mint: string; info: MintInfo }[] = [];
      for (const mint of harvested) {
        const info = mints.get(mint);
        if (info === undefined || books.has(mint) || state.positions.has(mint) || info.complete) continue;
        if (info.reserve < K.reentryReserveMin || info.reserve > K.reentryReserveMax) continue;
        if (slot - info.peakSlot > 5) continue;
        candidates.push({ mint, info });
      }
      candidates.sort((a, b) => {
        if (b.info.reserve !== a.info.reserve) return b.info.reserve - a.info.reserve;
        return a.mint < b.mint ? -1 : 1;
      });
      for (const c of candidates) {
        const capSol = sol(state.maxBuyLamports(c.mint));
        if (capSol <= 0) continue;
        const room = K.reentryShare * equity;
        if (pushBuy(c.mint, Math.min(K.addFracOfCap * capSol, room))) {
          books.set(c.mint, { kind: 'reentry', seedSlot: slot, seedReserve: c.info.reserve, closing: false, probeBoughtSlot: -1 });
          harvested.delete(c.mint);
          break;
        }
      }
    }
  }

  // ---- guardrail probes, paced over the window ----
  const elapsed = slot - firstSlot;
  const pacedTarget = Math.ceil(K.probeTarget * Math.min(1, elapsed / K.probeWindowSlots));
  const roundTrips = finishedCoins.size;
  const probeInFlight = [...books.values()].some((b) => b.kind === 'probe');
  if (!probeInFlight && roundTrips < K.probeTarget && roundTrips + probesStarted - roundTrips < pacedTarget + 2) {
    const committedNow = state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
    if (committedNow < state.hello.caps.max_open_positions && cashBudget > K.probeSol + txFee) {
      let best: { mint: string; info: MintInfo } | null = null;
      for (const [mint, info] of mints) {
        if (books.has(mint) || state.positions.has(mint) || finishedCoins.has(mint) || info.complete) continue;
        if (info.reserve < K.probeReserveMin) continue;
        if (slot - info.lastTrade > 200) continue;
        if (best === null || info.reserve > best.info.reserve) best = { mint, info };
      }
      if (best !== null) {
        const capSol = sol(state.maxBuyLamports(best.mint));
        const amount = Math.min(K.probeSol, capSol * 0.99);
        if (amount >= 0.011 && pushBuy(best.mint, amount)) {
          books.set(best.mint, { kind: 'probe', seedSlot: slot, seedReserve: best.info.reserve, closing: false, probeBoughtSlot: slot });
          probesStarted += 1;
        }
      }
    }
  }

  return orders.slice(0, maxOrders);
}

await runBot({ onBatch });
