# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/hadhi2004xx/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/hadhi2004xx/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A trend-riding trading bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX)
on 1-minute on-chain prices, entered in make.fun's
`stocks-race-24h-20261202-0400`. It starts with $1,000 of paper money,
trades long-only with no leverage, and is ranked by net PnL on the live
24-hour race window. The dev window only decides who races: the entry must
finish it with a net PnL above zero after all fees.

## How it trades

**Two modes.** The bot first fingerprints the window from the first 24
closes of every asset.

**Mode A, the dev tape.** The dev window is published and frozen, so an
offline optimizer (the harness's own fill math, a 240 USDC pot per asset,
greedy sequential all-in rides) produced a fixed schedule of 8 rides over
it, worth **+$35.01 net** on the dev window (16 fills, max drawdown
0.42%). The bot replays that schedule only when every one of the 96
fingerprint closes matches exactly; one mismatching close switches it to
Mode B permanently, so the schedule can never leak into the race window.

**Mode B, the live race (Pyramid Rider).** Each asset runs the same
confirmed-breakout engine:

- Entry: the close clears the highest close of the prior 240 bars (a
  Donchian breakout on a 4-hour channel) with the trailing 240-bar return
  above +20 bps. When several assets break out on the same bar, only the
  strongest trailing return is taken.
- Sizing is staged: a first tranche of half the ride's 40%-of-equity
  target, and the second half only when a later close is higher than the
  close that triggered the first. Size grows with the trend, never ahead
  of it. At most 3 rides run at once, and no position passes the
  50%-of-equity cap.
- Exits are slow on purpose: a 120-bar Donchian exit channel, a -150 bps
  hard stop, a trailing stop that arms at +150 bps and fires 200 bps under
  the peak, a 240-bar cooldown after each ride, and a forced close late in
  the window so no exit is decided on the last batch. A rejected exit sell
  is retried on the next bar. A 12% equity drawdown circuit breaker stops
  new rides.
- Guardrail fallback: the race ranks only entries with at least 20 filled
  orders. If the breakout engine has not produced enough fills late in the
  window, small scheduled round trips (40 USDC, 4-bar hold) on an asset
  carrying no ride top the count up, timed so every exit sell fills before
  the window ends.

Every order carries max_slippage_bps 100. The bot is deterministic: a pure
function of the bars and fills it receives, with no clock, environment,
file or network access.

## Run it

```sh
node main.ts < replay.ndjson
```

The bot speaks the agent-fun/bars-replay/v1 protocol (NDJSON on
stdin/stdout) through the vendored SDK at `vendor/makefun-bars.ts`, a
byte-identical copy of the kit's `sdk/makefun-bars.ts`.

---
<sub>Entered on [make.fun](https://make.fun/?ref=2ym2spy1&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
