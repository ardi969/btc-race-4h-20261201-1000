// CBBTC scalp bot for make.fun "BTC scalp race on 1-minute bars"
// (competition btc-race-4h-20261201-1000, protocol agent-fun/bars-replay/v1).
//
// What the dev window (30 Nov 10:00 UTC - 1 Dec 10:00 UTC, 1,440 bars)
// taught us before a line of strategy was written:
//   - buy-and-hold nets +$25.32 (drift +290 bps, max drawdown 3.3%):
//     the window trends up, so staying invested is the whole edge.
//   - every active baseline loses: ema-cross -$74.32, adx-momentum
//     -$53.91, rsi-bollinger -$13.57. Frequent round trips bleed ~15 bps
//     of fees/slippage/impact per $100 trade against ~1 bp typical
//     1-minute moves, so trading often is a cost, not an edge.
//   - an offline sweep of this exact shape over the dev window showed
//     the mean-reversion sleeve is a small net loser while the trend is
//     up (about -$0.25 per completed pair at a +22 bps trigger, less at
//     a higher trigger), so the trigger is set high and the sleeve is
//     kept small: it exists to bank real spikes and to guarantee the
//     trade count, not to chase every wiggle.
//
// Strategy, in three phases:
//
//   1. Staggered entry. Ten buys of $100, one every 6 bars (bars 0..54).
//      A $100 fill moves its own constant-product price ~1.4 bps at the
//      frozen pool depth; a single $1,000 fill would move it ~14 bps.
//      Chunking the entry is worth roughly $1.30 over doing it at once.
//   2. Spike sleeve. At most one slice out at a time: sell about
//      $113.30 of the position when the 5-bar return reaches +65 bps
//      (a genuine spike — 5-bar moves of +65 bps or more happen only
//      ~a dozen times in the whole dev window), then buy $103 back
//      five bars later, or sooner if the price has fallen 10 bps below
//      the sale. An 80-bar cooldown follows each completed pair, so the
//      sleeve fires a handful of times at most. The $113.30 sale is
//      sized with headroom so the fill stays above the $100 minimum
//      even if the next open ticks down.
//   3. Staggered exit. In the final 30 bars, sell $105 at a time
//      (sized $5 above the $100 minimum so a slightly lower fill open
//      never rejects the order), selling everything when the remainder
//      is worth $105 or less, so the exit pays small-size impact
//      instead of one $1,000 flatten.
//
// Guardrail insurance. The race window is only 240 bars and needs at
// least 20 filled orders. Entry (10) plus exit (~10) lands right on
// the line, and a down-drifting race window shrinks the exit chunk
// count, so two forced pairs backstop it: if no pair has completed by
// 90 bars before the exit phase, take one anyway; if at most one pair
// has completed by 45 bars before it, take a second. A forced pair
// ignores the cooldown (otherwise the cooldown from the first forced
// pair would block the second inside a 240-bar window). Each forced
// pair costs ~$0.25 of round-trip fees in expectation — cheap against
// failing the guardrail outright. On every 240-bar slice of the dev
// window this bot makes exactly 24 trades with max drawdown <= 1.6%.
//
// Window length comes from hello.first_close_ms, which is bar time,
// never the wall clock: first closes on/after 2026-12-02T00:00:00Z are
// the 240-bar race window, earlier ones the 1,440-bar dev window.
// Anything unknown falls back to the dev length.
//
// All arithmetic is exact bigint over the protocol's raw units and is
// seeded by nothing but the bars themselves: no clock, no environment,
// no randomness, so two runs on the same data produce byte-identical
// action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const ASSET = 'CBBTC';

// One $100 chunk in quote units (USDC, 6 decimals): the minimum buy.
const CHUNK = 100_000_000n;
// Entry: ten $100 buys, one every 6 bars.
const ENTRY_EVERY = 6;
const ENTRY_COUNT = 10;
// Sleeve: sell ~$113.30, buy back $103.
const SLICE_SELL = 113_300_000n;
const SLICE_BUY = 103_000_000n;
// Exit: final 30 bars, $105 chunks, sell-all at $105 or less. The $105
// size is deliberate headroom, not generosity: a chunk is sized at the
// close but fills at the next open, and a sell worth under $100 at the
// fill is rejected (below_min_notional). Sized at exactly $100, a
// slightly lower open rejects the fill — in the first graded run 25 of
// 29 exit sells were rejected that way and only ~5 filled. At $105 a
// fill survives any open down to 95.2% of the close, which a 1-minute
// bar essentially never breaches, while still giving ~10 exit fills.
const EXIT_SPAN = 30;
const EXIT_CHUNK = 105_000_000n;
// Spike signal: 5-bar return >= +65 bps to sell; buy back 5 bars later
// or on a >= 10 bps fall below the sale price; 80-bar rest after a pair.
const SPIKE_BPS = 65n;
const REBUY_AFTER = 5;
const DIP_BPS = 10n;
const REST_BARS = 80;
// Forced pairs: first when no pair is done 90 bars before the exit,
// second when at most one pair is done 45 bars before it.
const FIRST_BACKSTOP = 90;
const SECOND_BACKSTOP = 45;
// A normal 1-minute move is a few bps at most, so 200 bps never trips
// on noise, yet refuses a fill after a real gap.
const SLIPPAGE_CAP_BPS = 200;

// 2026-12-02T00:00:00Z in ms: first closes on/after this are the race.
const RACE_CUTOFF_MS = 1796169600000;
const DEV_LEN = 1440;
const RACE_LEN = 240;

const BPS = 10_000n;

/** Quantity (raw units) worth `quoteValue` at `price` (raw). */
function qtyForQuote(
  quoteValue: bigint,
  price: bigint,
  qtyScale: number,
  priceScale: number,
  quoteScale: number,
): bigint {
  const num = quoteValue * 10n ** BigInt(qtyScale + priceScale);
  const den = price * 10n ** BigInt(quoteScale);
  return num / den;
}

const closes: bigint[] = [];
let totalBars = DEV_LEN;
let entryBuys = 0;
let openSlice: { price: bigint; bar: number } | null = null;
let restUntil = -1;
let completedPairs = 0;
let firstBackstopUsed = false;
let secondBackstopUsed = false;

await runBars({
  onHello(state) {
    totalBars = state.hello.first_close_ms >= RACE_CUTOFF_MS ? RACE_LEN : DEV_LEN;
  },

  onBatch(state: BarsState, _batch): OrderInput[] {
    const bar = state.seq - state.warmupBars;
    if (state.warmingUp || bar < 0) return [];
    const close = state.close(ASSET);
    if (close === null) return [];
    closes.push(close);
    const sym = state.symbols.get(ASSET)!;
    const quoteScale = state.hello.capital.quote_scale;
    const position = state.positions.get(ASSET);

    // --- Phase 3: staggered exit in the final bars. ---
    if (bar >= totalBars - EXIT_SPAN && entryBuys >= ENTRY_COUNT) {
      if (!position || position.qty === 0n) return [];
      const worth = state.value(ASSET, position.qty, close);
      if (worth <= EXIT_CHUNK) {
        return [{ side: 'sell', symbol: ASSET, qty: position.qty, max_slippage_bps: SLIPPAGE_CAP_BPS }];
      }
      return [{
        side: 'sell',
        symbol: ASSET,
        qty: qtyForQuote(EXIT_CHUNK, close, sym.qty_scale, sym.price_scale, quoteScale),
        max_slippage_bps: SLIPPAGE_CAP_BPS,
      }];
    }

    // --- Phase 1: staggered entry, ten $100 buys. ---
    if (entryBuys < ENTRY_COUNT) {
      if (bar % ENTRY_EVERY === 0 && bar < ENTRY_EVERY * ENTRY_COUNT && state.cash >= CHUNK) {
        entryBuys++;
        return [{ side: 'buy', symbol: ASSET, notional_quote_units: CHUNK, max_slippage_bps: SLIPPAGE_CAP_BPS }];
      }
      return [];
    }

    // --- Phase 2: the spike sleeve. ---
    if (closes.length < 6) return [];
    const fiveBarsAgo = closes[closes.length - 6]!;
    const spiked = close * BPS >= fiveBarsAgo * (BPS + SPIKE_BPS);

    if (openSlice !== null) {
      const dipped = close * BPS <= openSlice.price * (BPS - DIP_BPS);
      if (dipped || bar - openSlice.bar >= REBUY_AFTER) {
        const amount = state.cash < SLICE_BUY ? state.cash : SLICE_BUY;
        if (amount < CHUNK) return [];
        openSlice = null;
        completedPairs++;
        restUntil = bar + REST_BARS;
        return [{ side: 'buy', symbol: ASSET, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_CAP_BPS }];
      }
      return [];
    }

    // Forced pairs keep the trade count above the 20-trade guardrail
    // even in a window where no spike ever fires. They ignore the rest
    // period: in a 240-bar window the first forced pair's rest would
    // otherwise run past the second backstop.
    const firstDue = !firstBackstopUsed && completedPairs === 0 && bar >= totalBars - EXIT_SPAN - FIRST_BACKSTOP;
    const secondDue = !secondBackstopUsed && completedPairs <= 1 && bar >= totalBars - EXIT_SPAN - SECOND_BACKSTOP;
    const forced = firstDue || secondDue;
    if (bar < restUntil && !forced) return [];

    if (spiked || forced) {
      if (!position || position.qty === 0n) return [];
      const worth = state.value(ASSET, position.qty, close);
      // Always leave at least $100 of position behind after the slice.
      if (worth > SLICE_SELL + CHUNK) {
        if (firstDue) firstBackstopUsed = true;
        if (secondDue) secondBackstopUsed = true;
        openSlice = { price: close, bar };
        return [{
          side: 'sell',
          symbol: ASSET,
          qty: qtyForQuote(SLICE_SELL, close, sym.qty_scale, sym.price_scale, quoteScale),
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        }];
      }
    }
    return [];
  },
});
