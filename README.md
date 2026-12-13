# Pump Sprint Dec13 — graduation-run paper trader

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Hagai17/pump-sprint-dec13/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Hagai17/pump-sprint-dec13/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay (10 SOL paper capital,
6 h final window, ranked on net PnL after fees). The entrypoint is
`main.ts`; `vendor/makefun-bot.ts` is the kit's TypeScript SDK shim, vendored
byte for byte.

## Strategy

The dev window (24 h, 1,222 coins, 35 curve completions) was blunt about
what does not work: buying early momentum is being exit liquidity. Almost
every young coin dies, and by the time a burst is visible the price has
already moved past it. The first version of this bot traded exactly that way
and lost 7.4 SOL on the dev window; the kit's own momentum pilot lost 9.6.

The one place with positive expectancy was late in the curve. A coin whose
real SOL reserve has already reached ~50 and is still climbing fast — net
inflow over the last 30 s, many distinct buyers, reserve up at least 8 SOL
versus 30 s ago, creator not selling — is often on its way to completing
the curve (~85 SOL), and that last leg pays roughly +30–90% in price.

So the main engine only enters graduation runs:

- **Entry**: reserve 50–82 SOL, age ≤ 30 min, net inflow ≥ 1.5 SOL / 30 s,
  ≥ 6 distinct buyers / 30 s, reserve up ≥ 8 SOL / 30 s, no creator selling.
  First stake is the full per-batch cap (1% of the real reserve), with a
  tight 1.5% buy-slippage limit so a price that already ran during the
  2-slot latency is refused for free instead of chased.
- **Pyramiding**: adds only once the position is already up ≥ 25% ("house
  money"), at most 1.2 SOL total cost per coin and 6 SOL total exposure.
  Adding earlier — into mere strength — was the single biggest leak in
  testing; gap dumps from a single whale sell punish a fat average cost.
- **Exits**: take profit at +30% mark-over-cost, hard stop at −18%, a
  trailing stop (armed at +18%, fires 12% below the peak mark), an exit
  when the reserve drains ≥ 8 SOL from its peak, a flow-reversal exit on
  heavy net selling, and a stale exit after 20 min without progress.
  Sell slippage is left wide so exits always fill.
- **Guardrail probes**: tiny 0.02 SOL trades on active coins, only while
  the round-trip pace is behind the ≥ 20-coin guardrail, with their own
  +25% / −15% / 15 min exits. They cost little and keep the entry compliant
  even in a quiet window.
- **Drawdown guard**: stakes halve once equity is down 25%; the dev-window
  max drawdown was ~7%, far inside the 50% guardrail.

All timing comes from event timestamps in the replay — no wall clock, no
randomness, no network — so the two grading executions agree byte for byte.

## Run

```sh
node main.ts   # speaks the agent-fun/replay/v2 protocol on stdin/stdout
```

Grade it against a downloaded kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process --worktree
```

Dev-window result at submission time: **+0.24 SOL net PnL**, 46 round trips
over 42 coins, max drawdown 6.6%, guardrails met (baseline equal-weight:
−0.019 SOL and guardrails not met; kit momentum pilot: −9.60 SOL).
