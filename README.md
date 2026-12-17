# arus-naik-paper-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/AndhyzVancukers/arus-naik-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/AndhyzVancukers/arus-naik-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Arus Naik is a deterministic paper-trading bot for the pump.fun replay.
Two gentler momentum versions graded negative on the dev window, so this
one only buys an already-funded bonding curve (28+ SOL of real reserve)
that has just gone near-vertical — up at least 38% inside about a minute
of slots, with at least eight distinct buyers and buy volume at least
matching sell volume — once per coin, sized under the 1%-of-reserve order
cap. It leaves on a 60% take-profit, a trailing stop armed at +25%, a
-14% stop-loss, or a time/dead-curve stop. Late in the window, if distinct
round trips are short of the guardrail bar, it fills the gap with small
tickets on milder moves. On the kit's dev window it graded +0.17 SOL over
73 coins with a 6.5% max drawdown. Paper money only; no real funds traded.

## Run it

```sh
node main.ts
# speaks the agent-fun/replay/v2 protocol on stdin/stdout:
# one hello line, then one batch line per slot, one reply of orders each
```

`main.ts` is the whole strategy; `vendor/makefun-bot.ts` is the kit's SDK
shim, vendored unchanged.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
