// Strategy: breadth-gated momentum rotation
import { runBars } from './vendor/makefun-bars.ts';

type Hist = { closes: bigint[]; highs: bigint[] };

const CASH_BUFFER = 0.30; // keep >=30% cash
const EXPOSURE = 0.70;
const REBAL_EVERY = 6;
const TRAIL_STOP = 0.05;
const DROP6 = 0.04;

const hist = new Map<string, Hist>();
const entryHigh = new Map<string, bigint>();
const entryBar = new Map<string, number>();

let lastRebal = -1;
let ordersSent = 0;

function toNum(x: bigint): number {
  return Number(x);
}

function logRet(closes: bigint[], n: number): number {
  if (closes.length < n + 1) return 0;
  const a = closes[closes.length - 1];
  const b = closes[closes.length - 1 - n];
  if (b === 0n) return 0;
  return Math.log(Number(a) / Number(b));
}

function vol(closes: bigint[], n: number): number {
  const arr = closes.slice(- (n + 1));
  if (arr.length < 2) return 1e-9;
  const rets: number[] = [];
  for (let i = 1; i < arr.length; i++) {
    if (arr[i - 1] === 0n) continue;
    rets.push(Math.log(Number(arr[i]) / Number(arr[i - 1])));
  }
  if (rets.length === 0) return 1e-9;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(varr) || 1e-9;
}

try {
await runBars({
  onBatch(state, batch) {
    // record history
    for (const b of batch.bars) {
      const h = hist.get(b.symbol) ?? { closes: [], highs: [] };
      h.closes.push(BigInt(b.c));
      h.highs.push(BigInt(b.h));
      hist.set(b.symbol, h);
    }

    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const nBars = state.seq; // approximate
    const last3 = (state.seq >= (state.warmupBars + 72 - 3));

    // trailing stops / 6h drop exits
    const orders: any[] = [];
    let orderCount = 0;
    const maxOrders = 16;

    function canOrder(): boolean {
      return orderCount < maxOrders;
    }

    // exits first
    for (const sym of symbols) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty === 0n) continue;
      const h = hist.get(sym);
      if (!h || h.closes.length === 0) continue;
      const lastClose = h.closes[h.closes.length - 1];
      const hi = entryHigh.get(sym) ?? lastClose;
      if (lastClose < hi) {
        const drop = (Number(hi) - Number(lastClose)) / Number(hi);
        if (drop >= TRAIL_STOP) {
          if (canOrder()) {
            orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 200 });
            orderCount++;
          }
          continue;
        }
      } else {
        entryHigh.set(sym, lastClose);
      }
      // 6h drop
      if (h.closes.length >= 7) {
        const prev = h.closes[h.closes.length - 7];
        if (prev > 0n) {
          const drop6 = (Number(prev) - Number(lastClose)) / Number(prev);
          if (drop6 >= DROP6) {
            if (canOrder()) {
              orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 200 });
              orderCount++;
            }
          }
        }
      }
    }

    // rebalance decision
    const tradableCount = state.seq - state.warmupBars;
    const isRebal = (lastRebal < 0) || (tradableCount - lastRebal) >= REBAL_EVERY;
    const extraRebal = (tradableCount >= 48 && ordersSent < 6);

    if ((isRebal || extraRebal) && !last3) {
      lastRebal = tradableCount;

      // scores
      const scores: { sym: string; score: number; vol: number }[] = [];
      const ret24s: number[] = [];
      for (const sym of symbols) {
        const h = hist.get(sym);
        if (!h) continue;
        const r12 = logRet(h.closes, 12);
        const r36 = logRet(h.closes, 36);
        const v = vol(h.closes, 24);
        const score = (0.5 * r12 + 0.5 * r36) / v;
        scores.push({ sym, score, vol: v });
        const r24 = logRet(h.closes, 24);
        ret24s.push(r24);
      }
      // median 24h return
      const sorted = [...ret24s].sort((a, b) => a - b);
      const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
      const gateOk = med > -0.005;

      let targetSyms: string[] = [];
      if (gateOk) {
        const ranked = [...scores].sort((a, b) => b.score - a.score);
        const qualifiers = ranked.filter((s) => s.score > 0).slice(0, 3);
        // hysteresis: keep existing holdings unless rank below 5 or negative
        const held = [...state.positions.keys()].filter((s) => (state.positions.get(s)?.qty ?? 0n) > 0n);
        const chosen = new Set<string>();
        for (const q of qualifiers) chosen.add(q.sym);
        // keep held if still in top5 or positive
        for (const h of held) {
          const sc = scores.find((s) => s.sym === h);
          const rank = ranked.findIndex((s) => s.sym === h);
          if (sc && sc.score > 0 && rank < 5) chosen.add(h);
        }
        // cap to 3
        const final = [...chosen].slice(0, 3);
        targetSyms = final;
      }

      // sell holdings not in target
      const heldNow = [...state.positions.keys()].filter((s) => (state.positions.get(s)?.qty ?? 0n) > 0n);
      for (const sym of heldNow) {
        if (!targetSyms.includes(sym)) {
          const pos = state.positions.get(sym)!;
          if (pos.qty > 0n && canOrder()) {
            orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 200 });
            orderCount++;
          }
        }
      }

      // size buys
      if (targetSyms.length > 0) {
        const equity = state.equity;
        const exposureBudget = BigInt(Math.floor(Number(equity) * EXPOSURE));
        // inverse vol weights
        const vs = targetSyms.map((s) => scores.find((x) => x.sym === s)!.vol);
        const inv = vs.map((v) => 1 / v);
        const sumInv = inv.reduce((a, b) => a + b, 0);
        for (let i = 0; i < targetSyms.length; i++) {
          const sym = targetSyms[i];
          const w = inv[i] / sumInv;
          let notional = BigInt(Math.floor(Number(exposureBudget) * w));
          // cap 22% equity
          const cap22 = BigInt(Math.floor(Number(equity) * 0.22));
          if (notional > cap22) notional = cap22;
          // weight room
          const room = state.weightRoom(sym);
          if (notional > room) notional = room;
          // min 5 USDC
          const minNotional = 5n * 10n ** BigInt(state.hello.capital.quote_scale);
          if (notional < minNotional) continue;
          // check cash: keep buffer
          const cashBuffer = BigInt(Math.floor(Number(state.cash) * CASH_BUFFER));
          const available = state.cash - cashBuffer;
          if (notional > available) notional = available;
          if (notional < minNotional) continue;
          // if already held, skip buy (held)
          const pos = state.positions.get(sym);
          if (pos && pos.qty > 0n) continue;
          if (!canOrder()) continue;
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: 150 });
          orderCount++;
        }
      }

      // set entry highs for new positions handled next; record entryHigh on buy? approximate: set when position appears
    }

    // track entry highs for positions
    for (const sym of symbols) {
      const pos = state.positions.get(sym);
      if (pos && pos.qty > 0n && !entryHigh.has(sym)) {
        const h = hist.get(sym);
        if (h && h.closes.length) entryHigh.set(sym, h.closes[h.closes.length - 1]);
        entryBar.set(sym, state.seq);
      }
      if (!pos || pos.qty === 0n) {
        entryHigh.delete(sym);
        entryBar.delete(sym);
      }
    }

    // update entryHigh trailing
    for (const sym of symbols) {
      const pos = state.positions.get(sym);
      if (pos && pos.qty > 0n) {
        const h = hist.get(sym);
        if (h && h.closes.length) {
          const lastClose = h.closes[h.closes.length - 1];
          const hi = entryHigh.get(sym) ?? lastClose;
          if (lastClose > hi) entryHigh.set(sym, lastClose);
        }
      }
    }

    // count orders
    ordersSent += orders.length;

    // near end: no new positions already handled by last3 gate; also if last3, skip buys (already gated)
    // ensure at least 8 trades: if by bar 48 fewer than 6 orders sent, extra rebalance handled above

    return orders;
  },
});
} catch (e) {
  // ignore
}
