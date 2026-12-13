// Viral-breadth momentum bot for the pump.fun paper sprint (agent-fun/replay/v2).
//
// The hello message fixes the caps (open positions, orders per batch, the per-reply buy
// size cap as a share of real reserve); every batch then carries one slot of chain
// events, marks and fills, and this bot answers with the orders it wants decided on
// that slot. Orders fill a couple of slots later, so pending buys are tracked here
// and never double-sent.
//
// Idea: only join a coin when buying is broad and organic -- many distinct wallets
// pushing net SOL in over the last minute-ish window, no single wallet dominating,
// price rising but not vertical, and still near its peak. Start small, pyramid into
// strength while the breadth signal stays alive, and leave on a stop-loss, a wide
// trailing stop, or a time stop. A separate tiny probe programme round-trips enough
// distinct active coins to satisfy the participation guardrail, paced so it is done
// well inside a six-hour final window instead of at the end.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry gates (rolling windows are in slots; a slot is roughly 0.4s).
const WIN_LONG = 60;
const WIN_SHORT = 30;
const MIN_UNIQUE_BUYERS = 65;
const MIN_NET_LONG_SOL = 13;
const MAX_TOP_BUYER_SHARE = 0.15;
const MIN_BUYS_LONG = 20;
const MIN_MOMENTUM = 0.05;
const MAX_MOMENTUM = 2.0;
const MIN_REAL_RESERVE_SOL = 10;
const MAX_REAL_RESERVE_SOL = 60;
const MIN_AGE_SLOTS = 80;
const MIN_PEAK_RATIO = 0.75;

// Sizing and exits for main positions.
const FIRST_STAKE_SOL = 0.3;
const ADD_STAKE_SOL = 0.3;
const ADD_GAP_SLOTS = 2;
const MAX_STAKE_PER_MINT_SOL = 3;
const MAX_MAIN_EXPOSURE_SOL = 4;
const MAX_MAIN_POSITIONS = 4;
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 10_000;
const STOP_LOSS_RATIO = 0.85;
const TRAIL_ARM_RATIO = 1.08;
const TRAIL_EXIT_RATIO = 0.75;
const TIME_STOP_SLOTS = 600;
const EQUITY_FLOOR_SOL = 7.5;
const CASH_RESERVE_SOL = 0.05;

// Probe programme: small round trips on merely-active coins.
const PROBE_SOL = 0.015;
const PROBE_TARGET_DISTINCT = 26;
const PROBE_HOLD_SLOTS = 55;
const PROBE_PACE_SLOTS = 1400;
const PROBE_SLIPPAGE_BPS = 700;

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface PriceRec {
  slot: number;
  price: number;
}

interface MintInfo {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  peakPrice: number;
  lastPrice: number;
  realReserveSol: number;
  complete: boolean;
  trades: TradeRec[];
  headLong: number;
  headShort: number;
  netLong: number;
  netShort: number;
  buysLong: number;
  buyVolumeLong: number;
  buyerVolume: Map<string, number>;
  prices: PriceRec[];
  priceHead: number;
}

interface MainPos {
  mint: string;
  firstSlot: number;
  lastAddSlot: number;
  stakeSent: number;
  peakValue: number;
  pendingBuy: boolean;
  selling: boolean;
  everHeld: boolean;
}

interface ProbePos {
  mint: string;
  buySlot: number;
  open: boolean;
  selling: boolean;
  everHeld: boolean;
}

interface PendingMeta {
  kind: 'main' | 'probe';
  side: 'buy' | 'sell';
  mint: string;
  amountSol: number;
  costSol: number;
}

const infos = new Map<string, MintInfo>();
const mains = new Map<string, MainPos>();
const pendingMeta = new Map<string, PendingMeta>();
const blacklisted = new Set<string>();
const roundTripped = new Set<string>();
const probed = new Set<string>();
const watchlist = new Set<string>();
let probe: ProbePos | null = null;
let firstBatchSlot = -1;
let lastSweepSlot = -1;
let haltMain = false;
let orderSeq = 0;

function nextId(prefix: string): string {
  orderSeq += 1;
  return `${prefix}${orderSeq}`;
}

function infoFor(mint: string, slot: number): MintInfo {
  let info = infos.get(mint);
  if (info === undefined) {
    info = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      peakPrice: 0,
      lastPrice: 0,
      realReserveSol: 0,
      complete: false,
      trades: [],
      headLong: 0,
      headShort: 0,
      netLong: 0,
      netShort: 0,
      buysLong: 0,
      buyVolumeLong: 0,
      buyerVolume: new Map<string, number>(),
      prices: [],
      priceHead: 0,
    };
    infos.set(mint, info);
  }
  return info;
}

function prune(info: MintInfo, slot: number): void {
  const longCut = slot - WIN_LONG;
  while (info.headLong < info.trades.length && info.trades[info.headLong].slot <= longCut) {
    const t = info.trades[info.headLong];
    info.netLong -= t.buy ? t.sol : -t.sol;
    if (t.buy) {
      info.buysLong -= 1;
      info.buyVolumeLong -= t.sol;
      const left = (info.buyerVolume.get(t.user) ?? 0) - t.sol;
      if (left <= 1e-12) info.buyerVolume.delete(t.user);
      else info.buyerVolume.set(t.user, left);
    }
    info.headLong += 1;
  }
  const shortCut = slot - WIN_SHORT;
  while (info.headShort < info.trades.length && info.trades[info.headShort].slot <= shortCut) {
    const t = info.trades[info.headShort];
    info.netShort -= t.buy ? t.sol : -t.sol;
    info.headShort += 1;
  }
  if (info.headLong > 1024) {
    info.trades.splice(0, info.headLong);
    info.headShort -= info.headLong;
    info.headLong = 0;
  }
  while (
    info.priceHead + 1 < info.prices.length &&
    info.prices[info.priceHead + 1].slot <= shortCut
  ) {
    info.priceHead += 1;
  }
  if (info.priceHead > 1024) {
    info.prices.splice(0, info.priceHead);
    info.priceHead = 0;
  }
}

function referencePrice(info: MintInfo, slot: number): number {
  if (info.prices.length === 0) return 0;
  const rec = info.prices[info.priceHead];
  if (rec.slot > slot - WIN_SHORT) return 0;
  return rec.price;
}

function topBuyerShare(info: MintInfo): number {
  if (info.buyVolumeLong <= 0) return 1;
  let top = 0;
  for (const v of info.buyerVolume.values()) if (v > top) top = v;
  return top / info.buyVolumeLong;
}

await runBot({
  onHello(state) {
    // Caps come from hello; nothing to precompute beyond noting the run has started.
    void state.hello.caps.max_open_positions;
  },

  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot < 0) {
      firstBatchSlot = slot;
      lastSweepSlot = slot;
    }
    const caps = state.hello.caps;
    const orders: OrderInput[] = [];
    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

    // Fold this slot's events into per-mint rolling windows.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const info = infoFor(e.mint, e.slot);
        info.firstSlot = e.slot;
        info.lastSlot = e.slot;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0 && vq > 0) {
          info.lastPrice = vq / vt;
          if (info.lastPrice > info.peakPrice) info.peakPrice = info.lastPrice;
          info.prices.push({ slot: e.slot, price: info.lastPrice });
        }
      } else if (e.event === 'TradeEvent') {
        const info = infoFor(e.mint, e.slot);
        prune(info, e.slot);
        info.lastSlot = e.slot;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        info.realReserveSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        if (vt > 0 && vq > 0) {
          info.lastPrice = vq / vt;
          if (info.lastPrice > info.peakPrice) info.peakPrice = info.lastPrice;
          const last = info.prices[info.prices.length - 1];
          if (last !== undefined && last.slot === e.slot) last.price = info.lastPrice;
          else info.prices.push({ slot: e.slot, price: info.lastPrice });
        }
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        info.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        info.netLong += e.is_buy ? sol : -sol;
        info.netShort += e.is_buy ? sol : -sol;
        if (e.is_buy) {
          info.buysLong += 1;
          info.buyVolumeLong += sol;
          info.buyerVolume.set(e.user, (info.buyerVolume.get(e.user) ?? 0) + sol);
        }
        touched.add(e.mint);
      } else {
        const info = infoFor(e.mint, e.slot);
        info.complete = true;
        info.lastSlot = e.slot;
      }
    }

    // Resolve fills from earlier orders.
    for (const f of batch.fills) {
      const meta = pendingMeta.get(f.client_id);
      pendingMeta.delete(f.client_id);
      if (meta === undefined) {
        // Harness close (curve completed / flatten / write-off).
        if (f.side === 'sell' && f.status === 'filled') {
          roundTripped.add(f.mint);
          mains.delete(f.mint);
          if (probe !== null && probe.mint === f.mint) probe = null;
        }
        continue;
      }
      if (meta.kind === 'main') {
        const pos = mains.get(meta.mint);
        if (meta.side === 'buy') {
          if (pos !== undefined) {
            pos.pendingBuy = false;
            if (f.status !== 'filled') {
              pos.stakeSent -= meta.amountSol;
              if (pos.stakeSent <= 0.001 && !state.positions.has(meta.mint)) {
                mains.delete(meta.mint);
              }
            }
          }
        } else if (f.status === 'filled') {
          const proceeds = Number(BigInt(f.quote_lamports)) / LAMPORTS;
          roundTripped.add(meta.mint);
          if (meta.costSol > 0 && proceeds < 0.9 * meta.costSol) {
            blacklisted.add(meta.mint);
          }
          mains.delete(meta.mint);
        } else if (pos !== undefined) {
          pos.selling = false;
        }
      } else if (meta.side === 'buy') {
        if (probe !== null && probe.mint === meta.mint) {
          if (f.status === 'filled') probe.open = true;
          else probe = null;
        }
      } else if (f.status === 'filled') {
        roundTripped.add(meta.mint);
        if (probe !== null && probe.mint === meta.mint) probe = null;
      } else if (probe !== null && probe.mint === meta.mint) {
        probe.selling = false;
      }
    }

    // Track which tracked positions are actually held; drop ones closed elsewhere.
    for (const pos of [...mains.values()]) {
      if (state.positions.has(pos.mint)) pos.everHeld = true;
      else if (pos.everHeld && !pos.pendingBuy && !pos.selling) {
        roundTripped.add(pos.mint);
        mains.delete(pos.mint);
      }
    }
    if (probe !== null) {
      if (state.positions.has(probe.mint)) probe.everHeld = true;
      else if (probe.everHeld && probe.open && !probe.selling) {
        roundTripped.add(probe.mint);
        probe = null;
      }
    }

    // Estimated sell value of a holding: constant-product output less curve fees.
    const valueOf = (mint: string): number => {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined) return 0;
      if (curve === undefined || curve.virtual_token_reserves <= 0n) {
        return Number(holding.cost_lamports) / LAMPORTS;
      }
      const tokens = Number(holding.token_amount);
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      return ((vq * tokens) / (vt + tokens)) * 0.9875 / LAMPORTS;
    };

    let equity = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equity += valueOf(mint);
    if (equity <= EQUITY_FLOOR_SOL) haltMain = true;

    const sellAll = (kind: 'main' | 'probe', mint: string, costSol: number): boolean => {
      const holding = state.positions.get(mint);
      if (holding === undefined || orders.length >= caps.max_orders_per_batch) return false;
      const id = nextId(kind === 'main' ? 'ms' : 'ps');
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingMeta.set(id, { kind, side: 'sell', mint, amountSol: 0, costSol });
      return true;
    };

    // Exits for main positions first, so a closing slot frees room in the same batch.
    for (const pos of [...mains.values()]) {
      const holding = state.positions.get(pos.mint);
      if (holding === undefined || pos.selling || pos.pendingBuy) continue;
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      const value = valueOf(pos.mint);
      if (value > pos.peakValue) pos.peakValue = value;
      const stopLoss = cost > 0 && value <= STOP_LOSS_RATIO * cost;
      const trailing =
        cost > 0 &&
        pos.peakValue >= TRAIL_ARM_RATIO * cost &&
        value <= TRAIL_EXIT_RATIO * pos.peakValue;
      const timeStop = slot - pos.firstSlot >= TIME_STOP_SLOTS;
      if (haltMain || stopLoss || trailing || timeStop) {
        if (sellAll('main', pos.mint, cost)) pos.selling = true;
      }
    }

    // Probe exit after its short hold, or sooner if it is collapsing.
    if (probe !== null && probe.open && !probe.selling) {
      const holding = state.positions.get(probe.mint);
      if (holding !== undefined) {
        const cost = Number(holding.cost_lamports) / LAMPORTS;
        const value = valueOf(probe.mint);
        const heldLongEnough = slot - probe.buySlot >= PROBE_HOLD_SLOTS;
        const collapsing = cost > 0 && value <= 0.7 * cost;
        if (heldLongEnough || collapsing) {
          if (sellAll('probe', probe.mint, cost)) probe.selling = true;
        }
      }
    }

    const mainExposure = (): number => {
      let total = 0;
      for (const pos of mains.values()) if (!pos.selling) total += pos.stakeSent;
      return total;
    };

    const buy = (
      kind: 'main' | 'probe',
      mint: string,
      amountSol: number,
      slippageBps: number,
    ): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      if (amountSol <= 0 || freeCash < amountSol + CASH_RESERVE_SOL) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(amountSol, capSol);
      if (amount < 0.01) return false;
      const id = nextId(kind === 'main' ? 'mb' : 'pb');
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: slippageBps,
      });
      pendingMeta.set(id, { kind, side: 'buy', mint, amountSol: amount, costSol: 0 });
      freeCash -= amount;
      return true;
    };

    // Pyramid into main positions while breadth is still alive and price holds up.
    if (!haltMain) {
      for (const pos of [...mains.values()]) {
        const holding = state.positions.get(pos.mint);
        if (holding === undefined || pos.selling || pos.pendingBuy) continue;
        if (slot - pos.lastAddSlot < ADD_GAP_SLOTS) continue;
        if (pos.stakeSent >= MAX_STAKE_PER_MINT_SOL - 0.01) continue;
        const exposure = mainExposure();
        if (exposure >= MAX_MAIN_EXPOSURE_SOL - 0.01) continue;
        const info = infos.get(pos.mint);
        if (info === undefined || info.complete) continue;
        prune(info, slot);
        if (info.buyerVolume.size < 35) continue;
        if (info.netLong < 3) continue;
        if (info.peakPrice <= 0 || info.lastPrice < 0.65 * info.peakPrice) continue;
        const cost = Number(holding.cost_lamports) / LAMPORTS;
        if (cost > 0 && valueOf(pos.mint) < 0.88 * cost) continue;
        const want = Math.min(
          ADD_STAKE_SOL,
          MAX_STAKE_PER_MINT_SOL - pos.stakeSent,
          MAX_MAIN_EXPOSURE_SOL - exposure,
        );
        const capSol = Number(state.maxBuyLamports(pos.mint)) / LAMPORTS;
        const amount = Math.min(want, capSol);
        if (amount < 0.05) continue;
        if (buy('main', pos.mint, amount, BUY_SLIPPAGE_BPS)) {
          pos.stakeSent += amount;
          pos.lastAddSlot = slot;
          pos.pendingBuy = true;
        }
      }
    }

    // Fresh main entries from coins traded on this slot.
    if (!haltMain && mains.size < MAX_MAIN_POSITIONS) {
      interface Candidate {
        mint: string;
        score: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        const near = infos.get(mint);
        if (near !== undefined && !near.complete) {
          prune(near, slot);
          if (near.buyerVolume.size >= 55 && near.netLong >= 10) watchlist.add(mint);
        }
      }
      const entryUniverse = new Set<string>([...touched, ...watchlist]);
      for (const mint of entryUniverse) {
        if (mains.has(mint) || blacklisted.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        if (probe !== null && probe.mint === mint) continue;
        const info = infos.get(mint);
        if (info === undefined || info.complete) {
          watchlist.delete(mint);
          continue;
        }
        if (slot - info.lastSlot > 45) {
          watchlist.delete(mint);
          if (!touched.has(mint)) continue;
        }
        prune(info, slot);
        if (slot - info.firstSlot < MIN_AGE_SLOTS) continue;
        if (info.realReserveSol < MIN_REAL_RESERVE_SOL) continue;
        if (info.realReserveSol > MAX_REAL_RESERVE_SOL) continue;
        if (info.buyerVolume.size < MIN_UNIQUE_BUYERS) continue;
        if (info.netLong < MIN_NET_LONG_SOL) continue;
        if (info.buysLong < MIN_BUYS_LONG) continue;
        if (info.netShort < 0) continue;
        if (info.peakPrice <= 0 || info.lastPrice < MIN_PEAK_RATIO * info.peakPrice) continue;
        const ref = referencePrice(info, slot);
        if (ref <= 0) continue;
        const momentum = info.lastPrice / ref - 1;
        if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) continue;
        if (topBuyerShare(info) > MAX_TOP_BUYER_SHARE) continue;
        candidates.push({ mint, score: info.netLong + info.buyerVolume.size * 0.05 });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (mains.size >= MAX_MAIN_POSITIONS) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
        const exposure = mainExposure();
        if (exposure >= MAX_MAIN_EXPOSURE_SOL - 0.01) break;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
        const amount = Math.min(FIRST_STAKE_SOL, capSol, MAX_MAIN_EXPOSURE_SOL - exposure);
        if (amount < 0.08) continue;
        if (buy('main', cand.mint, amount, BUY_SLIPPAGE_BPS)) {
          mains.set(cand.mint, {
            mint: cand.mint,
            firstSlot: slot,
            lastAddSlot: slot,
            stakeSent: amount,
            peakValue: 0,
            pendingBuy: true,
            selling: false,
            everHeld: false,
          });
        }
      }
    }

    // Probe pacing: desired completions grow linearly and finish around two thirds
    // through a six-hour window, so a short final never leaves the guardrail short.
    if (probe === null && roundTripped.size < PROBE_TARGET_DISTINCT) {
      const elapsed = slot - firstBatchSlot;
      const desired = Math.min(
        PROBE_TARGET_DISTINCT,
        1 + Math.floor(elapsed / PROBE_PACE_SLOTS),
      );
      const committed =
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
      if (roundTripped.size < desired && committed < caps.max_open_positions) {
        let bestMint = '';
        let bestScore = -Infinity;
        for (const mint of touched) {
          if (mains.has(mint) || probed.has(mint) || blacklisted.has(mint)) continue;
          if (state.positions.has(mint) || roundTripped.has(mint)) continue;
          const info = infos.get(mint);
          if (info === undefined || info.complete) continue;
          prune(info, slot);
          if (slot - info.firstSlot < 15) continue;
          if (info.realReserveSol < 2 || info.realReserveSol > 80) continue;
          if (info.buysLong < 6 || info.buyerVolume.size < 5) continue;
          if (info.netLong < -1) continue;
          if (info.peakPrice <= 0 || info.lastPrice < 0.55 * info.peakPrice) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          if (capSol < PROBE_SOL) continue;
          const score = info.netLong + info.buyerVolume.size * 0.1;
          if (score > bestScore || (score === bestScore && mint < bestMint)) {
            bestScore = score;
            bestMint = mint;
          }
        }
        if (bestMint !== '' && buy('probe', bestMint, PROBE_SOL, PROBE_SLIPPAGE_BPS)) {
          probed.add(bestMint);
          probe = {
            mint: bestMint,
            buySlot: slot,
            open: false,
            selling: false,
            everHeld: false,
          };
        }
      }
    }

    // Forget long-quiet coins so memory stays bounded over a full day of batches.
    if (slot - lastSweepSlot >= 1000) {
      lastSweepSlot = slot;
      for (const info of [...infos.values()]) {
        if (slot - info.lastSlot <= 400) continue;
        if (mains.has(info.mint) || state.positions.has(info.mint)) continue;
        if (probe !== null && probe.mint === info.mint) continue;
        infos.delete(info.mint);
      }
    }

    return orders.slice(0, caps.max_orders_per_batch);
  },
});
