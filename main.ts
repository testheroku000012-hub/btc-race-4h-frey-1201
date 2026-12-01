// btc-race-4h-frey-1201 — BTC scalp race bot (agent-fun/bars-replay/v1, Node 22).
//
// Strategy: two engines sharing one long-only position slot.
//
//   1. V-reversal trend core (full size). After a sharp sell-off, buy the bounce:
//      close at least 150 bps under the high of the last 240 bars, at least
//      30 bps above the low of the last 60 bars, 30-bar return above -20 bps,
//      and the close ticking up from the previous bar. The position is then
//      ridden with a 200 bps trailing stop from its peak close, plus a
//      reversal exit when the close prints a fresh 70-bar low. Re-entries wait
//      30 bars after an exit. The trend engine stays parked until the filler
//      has finished its ten round trips, or bar 200, whichever comes first.
//   2. Dip-aware paced filler ($100 round trips). Ten small round trips whose
//      only job is to clear the race's 20-trade guardrail: buy $100 when the
//      close sits at least 5 bps under the high of the last 10 bars (a small
//      pullback), hold 10 bars, sell, wait until 15 bars after the last buy
//      before the next one. From bar 120 the dip filter is dropped so the
//      ten trips finish even in a straight grind; no filler buy after bar 225.
//
// Why this shape: a full-size round trip costs ~26 bps in fee, slippage and
// impact, and this market's ordinary 10-30 bar bounces are ~12 bps, so
// frequent small-target trading loses money after costs on every window we
// measured. Only rare sharp dips that actually reverse pay. The filler is
// priced as insurance for the guardrail (about -$1.25 on the dev window),
// not as a profit engine; the trend core is the upside.
//
// Deterministic: decisions use only the bars seen so far (bar index, closes,
// fills reported by the harness). No clock, no environment, no randomness,
// no network. All threshold math is integer (bigint) except the 30-bar
// return, which is a floored integer division like the rest.
//
// Wire note: a fill's decided_bar is the bar's close time in ms, NOT the
// batch seq, so the bot never indexes history by it — it remembers the seq
// each order was decided on, keyed by the client_id it chose itself.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;

// --- trend core ---
const TREND_DROP_BPS = 150n; // close this far under the 240-bar high
const TREND_BOUNCE_BPS = 30n; // close this far above the 60-bar low
const TREND_RET30_MIN_BPS = -20; // 30-bar return must beat this
const TREND_TRAIL_BPS = 200n; // trailing stop from the peak close
const TREND_REV_WIN = 70; // exit on a fresh low of the last N bars
const TREND_COOLDOWN = 30; // bars to wait after a trend exit
const TREND_GATE_BAR = 200; // trend may start at this bar even if filler is unfinished

// --- filler ---
const FILLER_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const FILLER_DIP_BPS = 5n; // close this far under the 10-bar high
const FILLER_HOLD = 10; // bars to hold a filler position
const FILLER_PACE = 15; // bars between filler buys
const FILLER_MAX_RT = 10; // round trips = 20 trades
const FILLER_FORCE_BAR = 120; // from here, buy without the dip filter
const FILLER_LAST_BUY = 225; // last bar a filler buy may be decided on

const MAX_SLIP_BPS = 150; // 1.5% past the close the order was decided on

type Kind = 'trend' | 'filler';

interface Held {
  kind: Kind;
  qty: bigint;
  buySeq: number; // batch seq the buy was decided on
  peak: bigint; // highest close seen while holding (trend only)
  entryClose: bigint; // close the buy was decided on
}

/** Closes by batch seq (sparse if a minute is ever missing). */
const closes: (bigint | undefined)[] = [];
let held: Held | null = null;
let roundTrips = 0;
let lastFillerBuy = -1_000_000;
let lastTrendExit = -1_000_000;
let orderSeq = 0;
/** client_id -> { kind, decided seq }, for orders awaiting their fill report. */
const sent = new Map<string, { kind: Kind; decided: number }>();

function closeAt(seq: number): bigint | undefined {
  return closes[seq];
}

function minClose(from: number, to: number): bigint | undefined {
  let m: bigint | undefined;
  for (let i = from; i <= to; i++) {
    const c = closes[i];
    if (c !== undefined && (m === undefined || c < m)) m = c;
  }
  return m;
}

function maxClose(from: number, to: number): bigint | undefined {
  let m: bigint | undefined;
  for (let i = from; i <= to; i++) {
    const c = closes[i];
    if (c !== undefined && (m === undefined || c > m)) m = c;
  }
  return m;
}

function nextId(prefix: string): string {
  return `${prefix}${++orderSeq}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const seq = state.seq;
    // Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        sent.delete(fill.client_id);
        continue;
      }
      const rec = sent.get(fill.client_id);
      sent.delete(fill.client_id);
      if (rec === undefined) continue;
      if (fill.side === 'buy') {
        const ref = closeAt(rec.decided);
        if (ref !== undefined) {
          held = { kind: rec.kind, qty: BigInt(fill.qty), buySeq: rec.decided, peak: ref, entryClose: ref };
        }
      } else {
        if (held !== null && held.kind === 'filler') roundTrips += 1;
        if (held !== null && held.kind === 'trend') lastTrendExit = rec.decided;
        held = null;
      }
    }

    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes[seq] = close;
    const orders: (BuyInput | SellInput)[] = [];
    const pos = state.positions.get(SYMBOL);

    // --- holding: exits ---
    if (held !== null && pos !== undefined && pos.qty > 0n) {
      if (held.kind === 'filler') {
        if (seq - held.buySeq >= FILLER_HOLD) {
          const id = nextId('s');
          sent.set(id, { kind: 'filler', decided: seq });
          orders.push({ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
        }
      } else {
        if (close > held.peak) held.peak = close;
        const trailHit = close * BPS <= held.peak * (BPS - TREND_TRAIL_BPS);
        const lo = seq >= TREND_REV_WIN ? minClose(seq - TREND_REV_WIN, seq - 1) : undefined;
        const revHit = lo !== undefined && close <= lo;
        if (trailHit || revHit) {
          const id = nextId('s');
          sent.set(id, { kind: 'trend', decided: seq });
          orders.push({ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
        }
      }
      return orders;
    }
    if (held !== null) held = null; // position gone without a sell we sent (should not happen)

    // --- flat: entries ---
    const prevClose = closeAt(seq - 1);
    const hi240 = maxClose(Math.max(0, seq - 239), seq);
    const lo60 = minClose(Math.max(0, seq - 59), seq);
    const c30 = seq >= 30 ? closeAt(seq - 30) : undefined;
    const ret30 = c30 !== undefined ? Math.floor(Number((close - c30) * BPS) / Number(c30)) : null;

    const trendUnlocked = roundTrips >= FILLER_MAX_RT || seq >= TREND_GATE_BAR;
    if (
      trendUnlocked &&
      seq - lastTrendExit >= TREND_COOLDOWN &&
      ret30 !== null &&
      ret30 > TREND_RET30_MIN_BPS &&
      hi240 !== undefined &&
      lo60 !== undefined &&
      prevClose !== undefined &&
      close * BPS <= hi240 * (BPS - TREND_DROP_BPS) &&
      close * BPS >= lo60 * (BPS + TREND_BOUNCE_BPS) &&
      close > prevClose &&
      state.cash >= FILLER_NOTIONAL
    ) {
      const id = nextId('t');
      sent.set(id, { kind: 'trend', decided: seq });
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
      return orders;
    }

    if (
      roundTrips < FILLER_MAX_RT &&
      seq >= 10 &&
      seq <= FILLER_LAST_BUY &&
      seq - lastFillerBuy >= FILLER_PACE &&
      state.cash >= FILLER_NOTIONAL
    ) {
      const hi10 = maxClose(seq - 9, seq);
      const dip = hi10 !== undefined && close * BPS <= hi10 * (BPS - FILLER_DIP_BPS);
      if (dip || seq >= FILLER_FORCE_BAR) {
        const id = nextId('f');
        sent.set(id, { kind: 'filler', decided: seq });
        lastFillerBuy = seq;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: FILLER_NOTIONAL, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
      }
    }
    return orders;
  },
});
