# Pump.fun Paper Trading Sprint — SnipePlus Bot

![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)
![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/luthfi130502/pump-fun-paper-trading-7774ae05/rank.svg)
![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/luthfi130502/pump-fun-paper-trading-7774ae05/reward.svg)

A Solana paper-trading bot for pump.fun memecoins, entered in the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on make.fun.

## Strategy (from first principles, tuned on the dev replay)

The bot trades the replay protocol `agent-fun/replay/v2` over stdin/stdout
(`hello` / `batch` / `done`, one `reply` per batch). Every decision is
deterministic — no clocks, no randomness — so two runs produce byte-identical
action logs.

**Entry — velocity snipe with buyer breadth.** A new coin is bought only when
its first trades show genuine crowd momentum:

- the first 10 trades arrive within 15 slots of creation (fast),
- buys are at least 70% of early volume (buy-dominant),
- at least 9 distinct buyers in those first trades (broad, not one whale),
- the creator has not sold in the first trades (no early dump),
- price is at or above its launch price.

**Sizing.** Each buy is at most 0.8% of the coin's real SOL reserves at
decision time (the harness caps orders at 1%), at least 0.012 SOL so every
round trip counts toward the 20-coin guardrail, and never more than the free
cash allows. At most 5 positions are open at once.

**Exit — tight stop, single take-profit, time stop.** Because pump.fun prices
gap through stops inside a single slot, the nominal stop is set tight so the
*realised* stop lands near the intended level. A position is closed in full
when it reaches the take-profit, when it falls to the stop, or when it has
not moved after the holding window. Buys use a tight slippage cap (the
harness rejects a buy for free when the price runs away in the 2-slot
latency, so the bot never chases a top); sells use a loose cap so exits
always fill.

**Risk.** No shorts, no leverage. A hard stop on every position keeps the
maximum drawdown far inside the 50% guardrail, and the bot only ever risks a
small fixed slice of capital per coin.

## Layout

- `main.ts` — the whole bot (protocol + strategy), no dependencies.
- `LICENSE` — MIT.

## Run locally

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
