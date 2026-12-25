# Pump.fun 6H Paper Sprint — Confirmed-Momentum Bot

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Humaedi95/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Humaedi95/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A defensive, fully deterministic trading bot for the pump.fun bonding-curve
replay (`agent-fun/replay/v2`). It never snipes a fresh mint and never chases a
vertical candle: round-trip fees are about 1.25% per side, so a coin must first
prove real demand before it earns a position.

## Strategy

- **Confirmed momentum entry.** A mint becomes a candidate only after roughly
  five minutes of broad-based buying: price up 20–120% over the window, at
  least 8 buys from at least 8 distinct buyers, buy volume at least 1.8x sell
  volume, at least 0.8 SOL of net inflow, and no single buyer dominating flow.
- **Survival, liquidity and extension filters.** A coin must still be
  trading ~5 minutes after creation (most mints die in their first minutes). Real reserve must sit between 5 and
  65 SOL (not one sell from zero, not about to complete), the coin must not
  already be up several x over ~20 minutes, and immediate sell pressure in the
  last minute vetoes the entry.
- **Small, capped sizing.** 0.2 SOL per position, further bounded by 90% of
  the harness size cap (1% of real reserve). At most five positions, one entry
  per mint ever, so the book stays diversified across many distinct mints.
- **Fast exits.** +15% take-profit, -20% stop-loss, a 9% trailing stop armed at
  +12%, a momentum-reversal exit on heavy recent selling, and a ~20 minute
  time stop. Sell slippage tolerance is permissive so an exit is never stuck
  in a dumping coin; buy tolerance is picky.

All parameters are named constants at the top of `main.ts`, each with the
reasoning behind its value. Decisions depend only on batch contents — no
clock, no randomness, no network — so two runs produce identical action logs.

## Running

The entrypoint is `main.ts` (Node 22+, TypeScript as-is), using the vendored
bot shim in `vendor/makefun-bot.ts`:

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Grade it locally from the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repository> --driver docker
```

## License

MIT — see [LICENSE](LICENSE).
