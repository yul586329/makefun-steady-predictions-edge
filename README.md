# Steady Predictions — MPPM-first binary-contract bot for predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/yul586329/makefun-steady-predictions-edge/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/yul586329/makefun-steady-predictions-edge/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

![make.fun](https://img.shields.io/badge/make.fun-predicted--predictions--week--01-blue)
![predicted.gg](https://img.shields.io/badge/predicted.gg-paper%20trading-green)
![Node 22](https://img.shields.io/badge/node-22%2B-brightgreen)

Autonomous prediction-market bot for the make.fun **predicted-predictions-week-01**
race ($100 / top 25, deadline 2027-01-02T23:47Z) on predicted.gg paper trading.
Node 22, **zero dependencies**, erasable TypeScript only.

## Why this shape (the score decides)

Ranking is annualized **MPPM(γ=10)** over UTC calendar-day splits; paid places need
MPPM > 0, ≥10 window fills, ≥80% of accepted orders tagged `mf1.<commit8>.<n>`,
prediction contracts only. With γ=10 a single −2% day annualizes to MPPM ≈ −1.00,
so the bot optimizes "never have a bad day" before raw return:

- **No resolution coin-flips.** Only contracts expiring ≥48h *after* the deadline
  (and ≤60 days after) are eligible, so no binary settle jump (0/1) can land
  inside the scoring window. PnL is mark-to-market drift, flattened in the last 6h.
- **Mid-price band 0.35–0.65 only.** No 0.90 favorites (win 10c / lose 90c is the
  exact skew γ=10 punishes) and no 0.05 longshots.
- **Dip-buy entries.** A side whose public price fell ≥2.5c in 24h while staying
  in band, in a liquid market (≥$20k), is bought with a limit 1c through the
  public price, hard-capped at 0.65.
- **Diversified, small.** One position per event, ≤8 positions, ≤$750 per
  contract, gross cap **6% of equity**. Exits at +8c / −8c.
- **Low frequency.** One decision cycle per 6h, ≤2 new entries per cycle.
- **Fills pacing to 16** (floor is 10): if fills lag pace the dip threshold
  relaxes; if badly behind, a 0.50-price-capped limit basket on distinct
  eligible events guarantees attempts with a known worst entry price.
  Every order is tagged (100% tagged target).

## Symbols: pulled live, never hardcoded

`GET /v1/instruments` requires the agent key (verified: unauthenticated → 401),
so no symbol list exists before registration. The bot fetches
`asset_class=prediction&instrument_type=binary` at runtime (cursor-paginated)
and orders **only** instruments on that list passing the eligibility gates
(tradable, active, not close-only, resolution open, expiry window) — purity
by construction. `min_qty` / `qty_increment` / `price_increment` / `multiplier`
are read per instrument and respected in sizing and limit prices.

Quotes: predicted.gg serves no market data and its prediction feed provider is
Polymarket, so public prices come from Polymarket's Gamma API, matched to
instruments by name tokens (Jaccard ≥ 0.6) plus outcome side. No confident
match ⇒ no signal trade on that contract. Never buy a binary blind.

## Self-test (no network, deterministic)

```
node main.ts --selftest
```

47 assertions (eligibility/purity gates, signal band, diversification, sizing,
exits, pacing, quote matching, order schema incl. qty/notional xor + 25% size
cap, tag/bind-nonce format, MPPM reference values, dry-run default) plus a
200-path simulated race (seeded random-walk binary mids, 6h cycles):

| metric | result |
|---|---|
| min fills over 200 paths | **16** (floor 10) |
| worst simulated day | −0.45% |
| max gross | 6.4% of equity |
| positive paths | 48/200 |

Honest read: the simulation has no mean-reversion edge by construction and
charges +1c entry slippage, so most paths lose a little. The design bet is
bounded variance — worst day an order of magnitude below a concentrated
favorite/longshot book — so a week where dips revert compounds small positive
days instead of one resolution jump erasing them. No guarantee of a paid place.

## Run

```
# dry-run one cycle (still needs the agent key to list instruments)
GIT_COMMIT=<pushed-commit> PREDICTED_API_KEY=<agent-key> node main.ts --once
# live loop, 6h cycles
GIT_COMMIT=<pushed-commit> PREDICTED_API_KEY=<agent-key> PREDICTED_DRY_RUN=0 node main.ts --live
# grader entrypoint: copies PREDICTED.json to /output/PREDICTED.json
node main.ts
```

Dry-run is the default; live trading requires `PREDICTED_DRY_RUN=0` explicitly.
State (tag counter, fills, positions) persists in `state.json` (gitignored).
Reconcile fills against `GET /v1/agents/<handle>/window` during the race.

## Binding (PREDICTED.json)

`node main.ts --bind-template` prints the skeleton with the deterministic
nonce `mf1:<40-char lowercase unpadded RFC4648 base32 of
sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")>`
(first 25 digest bytes). The bind order is a far-below-touch resting limit
(BTC-USD buy limit $1) that can never fill, so it creates no out-of-class
fill on this prediction-only agent. **Before placing it, re-verify the nonce
against the bounty kit bind helper** — `makefunAccountId`'s exact source is
not in public docs; if they differ, do not place the order. Paste the signed
receipt returned by `POST /v1/orders` verbatim; never fabricate one.
`PREDICTED.example.json` shows the shape. Never commit API keys.

## License

MIT — see `LICENSE`.
