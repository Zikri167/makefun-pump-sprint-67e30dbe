# makefun-pump-sprint-67e30dbe

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Zikri167/makefun-pump-sprint-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Zikri167/makefun-pump-sprint-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A viral-breadth momentum bot for the pump.fun paper sprint. It only joins a coin
when buying is broad and organic: many distinct wallets pushing net SOL in over a
rolling 60-slot window, no single wallet dominating, price rising over 30 slots
but not vertical, and still near its peak. Positions start small and pyramid into
strength while the breadth signal stays alive, then exit on a stop-loss, a wide
trailing stop, or a time stop. A paced programme of tiny probe round trips on
merely-active coins covers the distinct-mints guardrail well inside the window.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout: it reads the
hello message, answers each batch with orders for that slot, and uses the vendored
SDK shim in `vendor/makefun-bot.ts`. It is deterministic: no clock, no randomness.

Entered on [make.fun](https://make.fun/?ref=63s6rw9w&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe).
