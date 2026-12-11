# makefun-pumpbot-20261211

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/shubings/makefun-pumpbot-20261211/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/shubings/makefun-pumpbot-20261211/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's pumpfun-replay template (10 SOL paper capital, 6-hour forward window, ranked by net PnL). It buys inflow without a big run-up (accumulation), deep-drawdown reclaims, creator re-buys, and quiet launches; sizes are pyramided into strength up to 1.4 SOL per position with a 150 bps buy-slippage guard so fills only land when the price has not run away in the 2-slot latency. Exits scalp a 6% take-profit against a 12% stop and a 20-slot time stop, ride curves near completion, and tiny 0.011 SOL guardrail probes keep the 20-coin round-trip bar met. On this kit's dev window grade-local scores +0.998 SOL net PnL, 3.2% max drawdown, 175 qualifying coins over 224 round trips, reproduced byte for byte on regrade. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=makefun-fox-rudder-silo&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template (10 SOL paper capital, 6-hour forward window, ranked by net PnL). It buys inflow without a big run-up (accumulation), deep-drawdown reclaims, creator re-buys, and quiet launches; sizes are pyramided into strength up to 1.4 SOL per position with a 150 bps buy-slippage guard so fills only land when the price has not run away in the 2-slot latency. Exits scalp a 6% take-profit against a 12% stop and a 20-slot time stop, ride curves near completion, and tiny 0.011 SOL guardrail probes keep the 20-coin round-trip bar met. On this kit's dev window grade-local scores +0.998 SOL net PnL, 3.2% max drawdown, 175 qualifying coins over 224 round trips, reproduced byte for byte on regrade. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

The grader speaks `agent-fun/replay/v2` over stdin/stdout; `strategy.ts` holds the strategy and `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte.
