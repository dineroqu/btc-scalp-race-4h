# btc-scalp-race-4h

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/dineroqu/btc-scalp-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/dineroqu/btc-scalp-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A BTC scalp bot for make.fun's "BTC scalp race on 1-minute bars": it trades CBBTC/USDC on 1-minute bars, long only, from 1,000 USDC of paper money. An EMA(21)/EMA(60) trend core buys and sells in 8 tranches of $100, one per bar, and a peak-dip grid buys $100 when the close falls 25 bps below the running peak and sells each tranche 25 bps above its own entry price (at most 4 tranches, 40% of equity). Fully deterministic: no clock, no environment, no randomness.

## Strategy

- **Trend core (Layer 1).** EMA(21) over EMA(60) on closes, each seeded as the mean of its first span of closes. While the fast EMA is above the slow one the core scales in, $100 per bar up to 8 tranches; while it is below, it scales back out the same way. The core may use up to 100% of equity.
- **Peak-dip grid (Layer 2).** Tracks the running peak close, reset to the buy price after each grid buy. A $100 buy fires when the close falls 25 bps below the peak; that tranche sells when the close rises 25 bps above its own entry price. At most 4 tranches open, up to 40% of equity; grid sells run before grid buys each bar.
- **Execution.** Every order is a $100 tranche, because a full-size round trip pays ~26-40 bps in fees, slippage and impact while a $100 round trip pays ~15 bps. Buys in one reply share the cash, sells share the position, so two orders never overspend. Every order caps slippage at 100 bps from the latest close, and none is sent on the window's last batch, where it could never fill.

## Verification

Graded locally with the kit on the published dev window (`grade-local`, process driver): net PnL **+$8.58 USDC**, 205 trades, max drawdown 2.6%, 0 rejected orders, guardrails met, two executions reproduced byte for byte.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
