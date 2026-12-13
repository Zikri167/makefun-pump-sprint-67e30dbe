// Sprint trader: ikut arus beli yang ramai dan bersih, tambah posisi saat
// arus bertahan, keluar cepat saat nilai jatuh, dan selingi probe kecil
// supaya jumlah mint round-trip mencapai target guardrail.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000;

// Jendela pengamatan (slot).
const LONG_WIN = 60;
const SHORT_WIN = 30;

// Gerbang masuk posisi utama.
const MIN_UNIQUE_BUYERS = 70;
const MIN_NET_LONG = 14;
const MAX_TOP_BUYER_SHARE = 0.15;
const MIN_BUYS_LONG = 20;
const MOMENTUM_LOW = 0.05;
const MOMENTUM_HIGH = 2.0;
const RESERVE_LOW = 10;
const RESERVE_HIGH = 60;
const MIN_MINT_AGE = 80;
const NEAR_PEAK = 0.75;

// Ukuran dan risiko posisi utama.
const FIRST_STAKE = 0.2;
const ADD_STAKE = 0.2;
const ADD_GAP = 2;
const MAX_STAKE_PER_MINT = 2;
const MAX_EXPOSURE = 3;
const MAX_MAIN_POSITIONS = 4;
const BUY_SLIP_BPS = 400;
const SELL_SLIP_BPS = 10_000;
const STOP_RATIO = 0.85;
const TRAIL_ARM = 1.08;
const TRAIL_DROP = 0.75;
const TIME_STOP = 600;
const EQUITY_FLOOR = 8.0;
const CASH_RESERVE = 0.05;

// Probe kecil untuk mengejar target mint berbeda.
const PROBE_SIZE = 0.015;
const PROBE_TARGET = 26;
const PROBE_HOLD = 55;
const PROBE_PACE_SLOTS = 1400;
const PROBE_SLIP_BPS = 700;
const PROBE_STOP_RATIO = 0.7;

interface TradeRec {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  inLong: boolean;
  inShort: boolean;
}

interface PriceRec {
  slot: number;
  price: number;
}

interface MintInfo {
  firstSlot: number;
  lastSlot: number;
  complete: boolean;
  lastPrice: number;
  peakPrice: number;
  realReserve: number;
  trades: TradeRec[];
  netLong: number;
  netShort: number;
  buysLong: number;
  buyVolLong: number;
  buyerVol: Map<string, number>;
  prices: PriceRec[];
}

interface MainPos {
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
  amount: number;
  cost: number;
}

const infos = new Map<string, MintInfo>();
const mainPositions = new Map<string, MainPos>();
const watchlist = new Set<string>();
const blacklist = new Set<string>();
const probedMints = new Set<string>();
const roundTripped = new Set<string>();
const pendingMeta = new Map<string, PendingMeta>();

let probe: ProbePos | null = null;
let haltMain = false;
let startSlot = -1;
let lastSweepSlot = -1;
const idCounters = new Map<string, number>();

function nextId(prefix: string): string {
  const n = (idCounters.get(prefix) ?? 0) + 1;
  idCounters.set(prefix, n);
  return `${prefix}${n}`;
}

function infoFor(mint: string, slot: number): MintInfo {
  let info = infos.get(mint);
  if (!info) {
    info = {
      firstSlot: slot,
      lastSlot: slot,
      complete: false,
      lastPrice: 0,
      peakPrice: 0,
      realReserve: 0,
      trades: [],
      netLong: 0,
      netShort: 0,
      buysLong: 0,
      buyVolLong: 0,
      buyerVol: new Map(),
      prices: [],
    };
    infos.set(mint, info);
  }
  return info;
}

// Buang data yang keluar jendela; agregat dikurangi tepat sekali per trade.
function prune(info: MintInfo, slot: number): void {
  const longCut = slot - LONG_WIN;
  const shortCut = slot - SHORT_WIN;
  let drop = 0;
  for (const t of info.trades) {
    if (t.inLong && t.slot <= longCut) {
      t.inLong = false;
      info.netLong -= t.isBuy ? t.sol : -t.sol;
      if (t.isBuy) {
        info.buysLong -= 1;
        info.buyVolLong -= t.sol;
        const left = (info.buyerVol.get(t.user) ?? 0) - t.sol;
        if (left <= 1e-12) info.buyerVol.delete(t.user);
        else info.buyerVol.set(t.user, left);
      }
    }
    if (t.inShort && t.slot <= shortCut) {
      t.inShort = false;
      info.netShort -= t.isBuy ? t.sol : -t.sol;
    }
    if (!t.inLong && !t.inShort && t.slot <= longCut) drop += 1;
    else break;
  }
  if (drop > 0) info.trades.splice(0, drop);

  // Harga: simpan satu entri terakhir yang cukup tua sebagai referensi.
  let keepFrom = 0;
  for (let i = 0; i < info.prices.length; i++) {
    if (info.prices[i].slot <= shortCut) keepFrom = i;
    else break;
  }
  if (keepFrom > 0) info.prices.splice(0, keepFrom);
}

function referencePrice(info: MintInfo, slot: number): number | null {
  if (info.prices.length === 0) return null;
  const oldest = info.prices[0];
  return oldest.slot <= slot - SHORT_WIN ? oldest.price : null;
}

function notePrice(info: MintInfo, slot: number, price: number): void {
  if (!(price > 0)) return;
  info.lastPrice = price;
  if (price > info.peakPrice) info.peakPrice = price;
  const last = info.prices[info.prices.length - 1];
  if (last && last.slot === slot) last.price = price;
  else info.prices.push({ slot, price });
}

// Nilai jual perkiraan dari kurva constant-product, dipotong fee kasar.
function holdingValue(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (!holding) return 0;
  const cost = Number(holding.cost_lamports) / LAM;
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return cost;
  const vq = Number(curve.virtual_quote_reserves) / LAM;
  const vt = Number(curve.virtual_token_reserves);
  const tokens = Number(holding.token_amount);
  return ((vq * tokens) / (vt + tokens)) * 0.9875;
}

function exposure(): number {
  let total = 0;
  for (const pos of mainPositions.values()) total += pos.stakeSent;
  return total;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot < 0) {
      startSlot = slot;
      lastSweepSlot = slot;
    }
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = Number(state.freeCashLamports()) / LAM;
    let buysThisBatch = 0;

    const maxBuySol = (mint: string): number =>
      Number(state.maxBuyLamports(mint)) / LAM;

    // Kirim buy bila muat; kembalikan jumlah aktual yang terkirim.
    const sendBuy = (
      kind: 'main' | 'probe',
      mint: string,
      amount: number,
      slipBps: number,
    ): number => {
      if (orders.length >= maxOrders) return 0;
      if (!(amount > 0)) return 0;
      if (freeCash < amount + CASH_RESERVE) return 0;
      const actual = Math.min(amount, maxBuySol(mint));
      if (actual < 0.01) return 0;
      const clientId = nextId(kind === 'main' ? 'mb' : 'pb');
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint,
        quote_lamports: BigInt(Math.round(actual * LAM)),
        max_slippage_bps: slipBps,
      });
      pendingMeta.set(clientId, { kind, side: 'buy', mint, amount: actual, cost: 0 });
      freeCash -= actual;
      buysThisBatch += 1;
      return actual;
    };

    const sendSell = (
      kind: 'main' | 'probe',
      mint: string,
      slipBps: number,
    ): boolean => {
      if (orders.length >= maxOrders) return false;
      const holding = state.positions.get(mint);
      if (!holding) return false;
      const clientId = nextId(kind === 'main' ? 'ms' : 'ps');
      orders.push({
        side: 'sell',
        client_id: clientId,
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: slipBps,
      });
      pendingMeta.set(clientId, {
        kind,
        side: 'sell',
        mint,
        amount: 0,
        cost: Number(holding.cost_lamports) / LAM,
      });
      return true;
    };

    // 1) Lipat event slot ini ke state per-mint.
    const touched = new Set<string>();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const info = infoFor(ev.mint, slot);
        info.lastSlot = slot;
        const vt = Number(BigInt(ev.virtual_token_reserves));
        const vq = Number(BigInt(ev.virtual_quote_reserves));
        if (vt > 0) notePrice(info, slot, vq / vt);
      } else if (ev.event === 'TradeEvent') {
        const info = infoFor(ev.mint, slot);
        prune(info, slot);
        info.lastSlot = slot;
        info.realReserve = Number(BigInt(ev.real_quote_reserves)) / LAM;
        const vt = Number(BigInt(ev.virtual_token_reserves));
        const vq = Number(BigInt(ev.virtual_quote_reserves));
        if (vt > 0) notePrice(info, slot, vq / vt);
        const sol = Number(BigInt(ev.sol_amount)) / LAM;
        info.trades.push({
          slot,
          isBuy: ev.is_buy,
          sol,
          user: ev.user,
          inLong: true,
          inShort: true,
        });
        const signed = ev.is_buy ? sol : -sol;
        info.netLong += signed;
        info.netShort += signed;
        if (ev.is_buy) {
          info.buysLong += 1;
          info.buyVolLong += sol;
          info.buyerVol.set(ev.user, (info.buyerVol.get(ev.user) ?? 0) + sol);
        }
        touched.add(ev.mint);
      } else {
        const info = infoFor(ev.mint, slot);
        info.complete = true;
      }
    }

    // 2) Selesaikan fill yang kembali.
    for (const fill of batch.fills) {
      const meta = pendingMeta.get(fill.client_id);
      if (meta) pendingMeta.delete(fill.client_id);
      const filled = fill.status === 'filled';
      if (!meta) {
        // Penutupan oleh harness (complete / flatten / writeoff).
        if (fill.side === 'sell' && filled) {
          roundTripped.add(fill.mint);
          mainPositions.delete(fill.mint);
          if (probe && probe.mint === fill.mint) probe = null;
        }
        continue;
      }
      if (meta.kind === 'main' && meta.side === 'buy') {
        const pos = mainPositions.get(meta.mint);
        if (pos) {
          pos.pendingBuy = false;
          if (filled) {
            pos.everHeld = true;
          } else {
            pos.stakeSent -= meta.amount;
            if (pos.stakeSent <= 0.001 && !state.positions.has(meta.mint)) {
              mainPositions.delete(meta.mint);
            }
          }
        }
      } else if (meta.kind === 'main' && meta.side === 'sell') {
        const pos = mainPositions.get(meta.mint);
        if (filled) {
          roundTripped.add(meta.mint);
          const proceeds = Number(BigInt(fill.quote_lamports)) / LAM;
          if (proceeds < 0.9 * meta.cost) blacklist.add(meta.mint);
          mainPositions.delete(meta.mint);
        } else if (pos) {
          pos.selling = false;
        }
      } else if (meta.kind === 'probe' && meta.side === 'buy') {
        if (probe && probe.mint === meta.mint) {
          if (filled) {
            probe.open = true;
            probe.everHeld = true;
          } else {
            probe = null;
          }
        }
      } else if (meta.kind === 'probe' && meta.side === 'sell') {
        if (probe && probe.mint === meta.mint) {
          if (filled) {
            roundTripped.add(meta.mint);
            probe = null;
          } else {
            probe.selling = false;
          }
        }
      }
    }

    // 3) Posisi yang hilang dari akun tanpa fill sell: anggap round-trip.
    for (const [mint, pos] of [...mainPositions]) {
      if (state.positions.has(mint)) pos.everHeld = true;
      else if (pos.everHeld && !pos.pendingBuy && !pos.selling) {
        roundTripped.add(mint);
        mainPositions.delete(mint);
      }
    }
    if (probe) {
      if (state.positions.has(probe.mint)) probe.everHeld = true;
      else if (probe.everHeld && probe.open && !probe.selling) {
        roundTripped.add(probe.mint);
        probe = null;
      }
    }

    // 4) Equity dan rem darurat.
    let equity = Number(state.cash) / LAM;
    for (const mint of state.positions.keys()) equity += holdingValue(state, mint);
    if (equity <= EQUITY_FLOOR) haltMain = true;

    // 5) Exit posisi utama lebih dulu.
    for (const [mint, pos] of mainPositions) {
      const holding = state.positions.get(mint);
      if (!holding || pos.selling || pos.pendingBuy) continue;
      const value = holdingValue(state, mint);
      const cost = Number(holding.cost_lamports) / LAM;
      if (value > pos.peakValue) pos.peakValue = value;
      const stopLoss = value <= STOP_RATIO * cost;
      const trailing =
        pos.peakValue >= TRAIL_ARM * cost && value <= TRAIL_DROP * pos.peakValue;
      const timeStop = slot - pos.firstSlot >= TIME_STOP;
      if (haltMain || stopLoss || trailing || timeStop) {
        if (sendSell('main', mint, SELL_SLIP_BPS)) pos.selling = true;
      }
    }

    // 6) Exit probe.
    if (probe && probe.open && !probe.selling && state.positions.has(probe.mint)) {
      const holding = state.positions.get(probe.mint)!;
      const value = holdingValue(state, probe.mint);
      const cost = Number(holding.cost_lamports) / LAM;
      if (slot - probe.buySlot >= PROBE_HOLD || value <= PROBE_STOP_RATIO * cost) {
        if (sendSell('probe', probe.mint, SELL_SLIP_BPS)) probe.selling = true;
      }
    }

    // 7) Pyramid add ke posisi utama yang arusnya masih hidup.
    if (!haltMain) {
      for (const [mint, pos] of mainPositions) {
        const holding = state.positions.get(mint);
        if (!holding || pos.selling || pos.pendingBuy) continue;
        if (slot - pos.lastAddSlot < ADD_GAP) continue;
        if (pos.stakeSent >= MAX_STAKE_PER_MINT - 0.01) continue;
        const exp = exposure();
        if (exp >= MAX_EXPOSURE - 0.01) continue;
        const info = infos.get(mint);
        if (!info || info.complete) continue;
        prune(info, slot);
        if (info.buyerVol.size < 35) continue;
        if (info.netLong < 3) continue;
        if (info.lastPrice < 0.65 * info.peakPrice) continue;
        const value = holdingValue(state, mint);
        const cost = Number(holding.cost_lamports) / LAM;
        if (value < 0.88 * cost) continue;
        const amount = Math.min(
          ADD_STAKE,
          MAX_STAKE_PER_MINT - pos.stakeSent,
          MAX_EXPOSURE - exp,
          maxBuySol(mint),
        );
        if (amount < 0.05) continue;
        const actual = sendBuy('main', mint, amount, BUY_SLIP_BPS);
        if (actual > 0) {
          pos.stakeSent += actual;
          pos.lastAddSlot = slot;
          pos.pendingBuy = true;
        }
      }
    }

    // 8) Entry utama baru dari mint yang disentuh slot ini + watchlist.
    if (!haltMain && mainPositions.size < MAX_MAIN_POSITIONS) {
      for (const mint of touched) {
        const info = infos.get(mint);
        if (!info || info.complete) continue;
        prune(info, slot);
        if (info.buyerVol.size >= 55 && info.netLong >= 10) watchlist.add(mint);
      }
      const universe = new Set<string>([...touched, ...watchlist]);
      interface Candidate {
        mint: string;
        score: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of universe) {
        const info = infos.get(mint);
        if (!info) continue;
        prune(info, slot);
        if (slot - info.lastSlot > 45) {
          watchlist.delete(mint);
          if (!touched.has(mint)) continue;
        }
        if (info.complete) continue;
        if (mainPositions.has(mint) || blacklist.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        if (probe && probe.mint === mint) continue;
        const buyers = info.buyerVol.size;
        if (buyers < MIN_UNIQUE_BUYERS) continue;
        if (info.netLong < MIN_NET_LONG) continue;
        if (info.buysLong < MIN_BUYS_LONG) continue;
        if (info.buyVolLong <= 0) continue;
        let topBuyer = 0;
        for (const vol of info.buyerVol.values()) if (vol > topBuyer) topBuyer = vol;
        if (topBuyer > MAX_TOP_BUYER_SHARE * info.buyVolLong) continue;
        const ref = referencePrice(info, slot);
        if (ref === null || !(ref > 0)) continue;
        const momentum = info.lastPrice / ref - 1;
        if (momentum < MOMENTUM_LOW || momentum > MOMENTUM_HIGH) continue;
        if (info.realReserve < RESERVE_LOW || info.realReserve > RESERVE_HIGH) continue;
        if (slot - info.firstSlot < MIN_MINT_AGE) continue;
        if (info.lastPrice < NEAR_PEAK * info.peakPrice) continue;
        if (info.netShort < 0) continue;
        candidates.push({ mint, score: info.netLong + buyers * 0.05 });
      }
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );
      for (const cand of candidates) {
        if (mainPositions.size >= MAX_MAIN_POSITIONS) break;
        if (
          state.committedPositionCount() + buysThisBatch >=
          state.hello.caps.max_open_positions
        ) {
          break;
        }
        const exp = exposure();
        if (exp >= MAX_EXPOSURE - 0.01) break;
        const amount = Math.min(FIRST_STAKE, maxBuySol(cand.mint), MAX_EXPOSURE - exp);
        if (amount < 0.08) continue;
        const actual = sendBuy('main', cand.mint, amount, BUY_SLIP_BPS);
        if (actual > 0) {
          mainPositions.set(cand.mint, {
            firstSlot: slot,
            lastAddSlot: slot,
            stakeSent: actual,
            peakValue: 0,
            pendingBuy: true,
            selling: false,
            everHeld: false,
          });
        }
      }
    }

    // 9) Probe berikutnya bila pace target belum tercapai.
    const elapsed = slot - startSlot;
    const desired = Math.min(PROBE_TARGET, 1 + Math.floor(elapsed / PROBE_PACE_SLOTS));
    if (
      probe === null &&
      roundTripped.size < PROBE_TARGET &&
      roundTripped.size < desired &&
      state.committedPositionCount() + buysThisBatch <
        state.hello.caps.max_open_positions
    ) {
      interface ProbeCand {
        mint: string;
        score: number;
      }
      const cands: ProbeCand[] = [];
      for (const mint of touched) {
        if (mainPositions.has(mint) || probedMints.has(mint)) continue;
        if (blacklist.has(mint) || roundTripped.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const info = infos.get(mint);
        if (!info || info.complete) continue;
        prune(info, slot);
        if (slot - info.firstSlot < 15) continue;
        if (info.realReserve < 2 || info.realReserve > 80) continue;
        if (info.buysLong < 6) continue;
        if (info.buyerVol.size < 5) continue;
        if (info.netLong < -1) continue;
        if (info.lastPrice < 0.55 * info.peakPrice) continue;
        if (maxBuySol(mint) < PROBE_SIZE) continue;
        cands.push({ mint, score: info.netLong + info.buyerVol.size * 0.1 });
      }
      cands.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );
      if (cands.length > 0) {
        const mint = cands[0].mint;
        const actual = sendBuy('probe', mint, PROBE_SIZE, PROBE_SLIP_BPS);
        if (actual > 0) {
          probedMints.add(mint);
          probe = { mint, buySlot: slot, open: false, selling: false, everHeld: false };
        }
      }
    }

    // 11) Sapu memori mint lama yang tidak lagi relevan.
    if (slot - lastSweepSlot >= 1000) {
      lastSweepSlot = slot;
      for (const [mint, info] of [...infos]) {
        if (slot - info.lastSlot <= 400) continue;
        if (mainPositions.has(mint) || state.positions.has(mint)) continue;
        if (probe && probe.mint === mint) continue;
        infos.delete(mint);
        watchlist.delete(mint);
      }
    }

    // Helper buy/sell sudah menolak order di atas cap per batch.
    return orders;
  },
});
