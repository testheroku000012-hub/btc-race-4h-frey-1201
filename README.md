# btc-race-4h-frey-1201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/testheroku000012-hub/btc-race-4h-frey-1201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/testheroku000012-hub/btc-race-4h-frey-1201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A bot for the make.fun bounty **btc-race-4h-20261201-1000** ("BTC scalp race on
1-minute bars", $100): it trades Coinbase Wrapped BTC (CBBTC) against USDC,
one 1-minute bar at a time, starting from $1,000 of paper money, long only.
It speaks `agent-fun/bars-replay/v1` on stdin/stdout (Node 22, standard
library plus the vendored kit SDK shim only — no network, no clock, no
randomness, fully deterministic).

## Strategy

Two engines share the single long-only position slot.

**1. V-reversal trend core (full size).** After a sharp sell-off, buy the
bounce: the close at least 150 bps under the high of the last 240 bars, at
least 30 bps above the low of the last 60 bars, 30-bar return above −20 bps,
and the close ticking up from the previous bar. The position is then ridden
with a 200 bps trailing stop from its peak close, plus a reversal exit when
the close prints a fresh 70-bar low. Re-entries wait 30 bars after an exit.
The trend engine stays parked until the filler has finished its ten round
trips, or bar 200, whichever comes first.

**2. Dip-aware paced filler ($100 round trips).** Ten small round trips whose
only job is to clear the race's 20-trade guardrail: buy $100 when the close
sits at least 5 bps under the high of the last 10 bars (a small pullback),
hold 10 bars, sell, and wait until 15 bars after the last buy before the
next one. From bar 120 the dip filter is dropped so the ten trips finish
even in a straight grind; no filler buy is decided after bar 225, so the
last sale still lands inside the window.

**Why this shape.** A full-size round trip costs ~26 bps in fee, slippage
and price impact, while this market's ordinary 10–30 bar bounces are only
~12 bps — so frequent small-target trading loses money after costs on every
window measured. Only rare sharp dips that actually reverse pay. The filler
is priced as insurance for the guardrail (about −$1.25 on the dev window),
not as a profit engine; the trend core is the upside.

## Dev-window results (30 Nov 10:00 UTC – 1 Dec 10:00 UTC, 1,440 bars)

Local grade (`grade-local --driver process --worktree`, kit as shipped):

| metric | value |
|---|---|
| Net PnL | **+$13.70** (+1.37%) |
| Trades | 24 (20 filler + 4 trend) |
| Win rate | 25.0% |
| Max drawdown | 1.35% |
| Fees | $2.40 |

Split: trend core +$14.95 on 2 round trips (one losing V at bar ~339,
−$4.96; one winning V at bar ~634, +$18.50, riding the recovery), filler
−$1.25 on 10 round trips. The dev window itself rose +290 bps overall
(range 586 bps), so the winning trade is a genuine dip-and-recovery, not a
buy-and-hold artefact.

Robustness — the same bot replayed on each consecutive 240-bar slice of
the dev window (a local harness with the harness's exact fill math):

| slice | bars | PnL | trades |
|---|---|---|---|
| 0 | 0–239 | −$1.25 | 20 |
| 1 | 240–479 | −$2.75 | 20 |
| 2 | 480–719 | −$1.54 | 20 |
| 3 | 720–959 | −$0.67 | 20 |
| 4 | 960–1199 | +$0.56 | 20 |
| 5 | 1200–1439 | −$0.49 | 20 |

Every slice completes exactly 20 trades (the guardrail minimum), so a
240-bar race window with no trend signal still clears the bar; the
filler's slice cost is −$0.49 to −$2.75 (mean −$0.98).

Parameter choices were taken at plateau centres, not spikes: the drop
threshold is flat for 140–175 bps, the reversal window is a plateau for
60–80 bars, and the 30-bar return gate is flat for −30 to −20 bps. A
200 bps drop filter (+$16.48 dev) was rejected because it rests on a
single trade; breakout-chasing and dip-buying variants were tested and
rejected — they lose money on most slices.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file for wallet
  `3hPZG2XoPySqGRMNEW9mkFg4MSF2g9zUNkyHqiZLhJV3`
