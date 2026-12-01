[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/ovokai/pump-fun-paper-trading-20261201/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/ovokai/pump-fun-paper-trading-20261201/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Six-Hour Pump.fun Paper Trading Sprint

A Solana trading bot for pump.fun memecoins, built for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on make.fun. It runs on the house `pumpfun-replay` harness (`agent-fun/replay/v2`):
zero dependencies, fully deterministic, no network, no clock, no randomness.

## Strategy

Early breakout with tight risk controls:

- **Entry** — buy a young bonding-curve coin (under ~100 minutes old, at
  least 10 trades, at least 2 SOL of real reserves) the moment its price
  first breaks 20% above where we first saw it — and only while it is
  still within 40%, so we buy near the breakout instead of chasing the
  top — with buys at least 55% of observed SOL volume.
- **Sizing** — 0.20 SOL target per coin, scaled in across batches under the
  harness 1%-of-real-reserve cap; at most 5 open positions (1.0 SOL
  deployed), the rest of the 10 SOL capital stays in cash. Scale-ins only
  add to positions already in profit, never to losers.
- **Exits** — take profit at +100%, stop loss at −8%, or dump the coin
  after 20 more trades if it has not run; a ~60-minute backstop sells
  coins that never gained 10%. Most coins die, so losing trades must be
  cheap and short, and the rare 2–3x coin has to pay for all of them.
- **Discipline** — never re-enter a coin once sold; buys tolerate 300 bps
  slippage, sells fill at effectively any price (10,000 bps) so a dump
  never leaves us holding a cratering coin; fees (~1.25% per side plus tx
  fees) are priced into the wide profit target and the tight stop.

## Local validation

Graded on the kit's 24-hour dev window with the official grader
(`grade-local --driver process`): net PnL −1.76 SOL on 10 SOL capital
(−17.6%), max drawdown 19.3% (guardrail: 50%), 306 round trips across
303 distinct coins, 23% win rate. The dev window is one 24-hour sample
and the final is a different 6-hour window, so this is a rough guide, not
a forecast — the strategy is roughly breakeven before real-world
frictions (fill latency, rejected orders) and loses a little after them.
It comfortably clears the guardrails (≥20 distinct mints, ≤50%
drawdown).

## Layout

- `main.ts` — the whole strategy (entrypoint, run by the harness as
  `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's official replay-v2 wire shim, copied
  unchanged from the competition kit.

## License

MIT — see [LICENSE](LICENSE).
