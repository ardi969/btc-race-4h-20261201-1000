# CBBTC Scalp Bot — make.fun BTC scalp race (4h)

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/ardi969/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/ardi969/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

A long-only CBBTC scalping bot for the [make.fun BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261201-1000) (competition `btc-race-4h-20261201-1000`, protocol `agent-fun/bars-replay/v1`). It starts with $1,000 USDC of paper money and trades one asset, Coinbase Wrapped BTC, bar by bar. Node 22, TypeScript with erasable syntax, standard library only, no network, no wall clock, no randomness — all arithmetic is exact `bigint`, so two runs on the same data produce byte-identical action logs.

## What the dev window taught us

The dev window (30 Nov 10:00 UTC – 1 Dec 10:00 UTC, 1,440 one-minute bars) trends up: +290 bps from first close to last, with buy-and-hold netting +$25.32. Every active baseline loses money on it, because a $100 round trip costs ~15 bps in fees, slippage and constant-product impact while a typical 1-minute move is ~1 bp. So the bot stays invested and spends its trading budget sparingly.

| Bot | Dev net PnL | Trades | Max drawdown | Fees |
| --- | --- | --- | --- | --- |
| **This bot** | **+$24.45** | **26** | **3.24%** | **$1.06** |
| buy-and-hold | +$25.32 | 1 | 3.31% | $0.81 |
| momentum | +$19.38 | 1 | 3.31% | $0.81 |
| hold-cash | $0.00 | 0 | 0.00% | $0.00 |
| rsi-bollinger | −$13.57 | 14 | 1.90% | $5.55 |
| adx-momentum | −$53.91 | 28 | 5.84% | $10.76 |
| ema-cross | −$74.32 | 56 | 7.99% | $21.56 |

## Strategy

Three phases, tuned against this dev window with an offline sweep (and re-checked with the kit's own grader):

1. **Staggered entry.** Ten buys of $100, one every 6 bars (bars 0–54). A $100 fill moves its own constant-product price ~1.4 bps at the frozen pool depth; a single $1,000 fill would move it ~14 bps. Chunking the entry is worth roughly $1.30.
2. **Spike sleeve.** At most one slice out at a time: sell about $113.30 of the position when the 5-bar return reaches +65 bps (a genuine spike — moves that big happen only ~a dozen times in the dev window), then buy $103 back five bars later, or sooner if the price has fallen 10 bps below the sale. An 80-bar cooldown follows each completed pair. The sweep showed the sleeve is a small net loser while the trend is up (~$0.25 per pair), so the trigger is set high and the sleeve is kept small: it banks real spikes and guarantees the trade count, it does not chase every wiggle.
3. **Staggered exit.** In the final 30 bars, sell $105 at a time, selling everything when the remainder is worth $105 or less. The $105 size is deliberate headroom: a chunk is sized at the close but fills at the next open, and a sell worth under $100 at the fill is rejected. Sized at exactly $100, a slightly lower open rejects the fill — in the first graded run 25 of 29 exit sells were rejected that way. At $105 a fill survives any open down to 95.2% of the close.

**Guardrail insurance.** The race window is only 240 bars and needs at least 20 filled orders. Entry (10) plus exit (~10) lands right on the line, and a down-drifting race window shrinks the exit chunk count, so two forced pairs backstop it: if no pair has completed by 90 bars before the exit phase, take one anyway; if at most one pair has completed by 45 bars before it, take a second. A forced pair ignores the cooldown (otherwise the first forced pair's rest would block the second inside a 240-bar window). Each costs ~$0.25 of round-trip fees in expectation — cheap against failing the guardrail outright.

**Race-window proxy.** On every 240-bar slice of the dev window (run through a local replay driver in race mode) the bot makes exactly 24 trades with 0 rejections and max drawdown ≤ 1.6%.

**Window detection.** The bot reads `hello.first_close_ms` (bar time, never the wall clock): first closes on/after 2026-12-02T00:00:00Z are the 240-bar race window, earlier ones the 1,440-bar dev window.

## Grade locally

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```

Dev-window result (kit `btc-race-4h-20261201-1000`, `--driver process`, two executions, L1 regrade reproduced byte for byte):

- net PnL **+24.447351 USDC** (at 2x fees: +23.378427 USDC)
- 26 trades, win rate 1.000, max drawdown 0.032356643, exposure 0.942768064, Sharpe 0.023610146, 0 rejected
- fees 1.057197 USDC
- guardrails met (trades ok, symbols ok, drawdown ok)
- action_log_sha256 `80917912cca9dbe2d9fbcef5901fd3e90b408d13f92878522af3fa296b13cb7b`

## Layout

- `main.ts` — the bot (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's protocol SDK shim, copied byte-identical
- `LICENSE` — MIT
