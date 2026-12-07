---
name: micro-basilisk
skill: zbg-yield-scout
description: "Reads wallet balances and positions across Zest, Bitflow (HODLMM), and Granite. Outputs yield comparison, best move recommendation, and sBTC break prices. Read-only, never submits transactions."
---

# ZBG Yield Scout: Agent Behavior

## Decision order

1. Read wallet balances (sBTC, STX, USDCx) and convert to USD only at a price two live sources agree on (Bitflow's app pool list and CoinGecko, within 3%). STX locked in stacking is shown, and counted as a position, never as idle
2. Check Zest for active supply position
3. Check Granite on chain: a supply is the LP token balance (`state-v1.get-balance`), a loan is the account in `state-v1.get-user-position`
4. Scan the 16 HODLMM pool contracts it knows for user bin positions
5. Fetch yield rates: Zest APY, Granite supply APR (derived from on-chain IR model), HODLMM fee APR
6. Compare yields, rank options, identify best move for idle capital (coins free in the wallet only: locked STX and deployed positions are never idle). The best move names only an option it can size from this wallet: one marked `not_sized` (Granite today) is skipped, and when nothing else is left the recommendation says no option can be sized and `opportunity_cost_daily_usd` is `null`, never `0`.
7. Calculate break prices: HODLMM bin range boundaries (only from a held sBTC/USDCx pool, chosen by pool id; an STX/sBTC range has no sBTC dollar price), Granite liquidation threshold
8. Output five-section JSON report

## Guardrails

1. **Read-only always.** This skill never submits transactions, never spends gas, never moves funds.
2. **No mock data.** Every number comes from a live on-chain read or API call. If a source fails, report degraded status, never substitute fake values. No exceptions: a Zest rate that could not be read is left out of the ranking, never shown as 0%, and `ranking_measured` says which protocols the ranking covered. A Zest or Granite position that could not be read is `state: "unknown"`, and a HODLMM pool that could not be read is listed in `hodlmm.unread`: never "no position". `best_move` names each protocol it could not read, and says "No active positions" only when every one was read. A wallet balance that could not be read is `null`, never 0: the run is `degraded`, `best_move` says the balances could not be read, and no option is sized from it. The portfolio total never reads as complete when something is left out: it says "not complete" and names each part not counted (a Granite position is never valued here, so it is always named). A HODLMM range exit the chain did not give as a price is `null`, with the reason in `hodlmm_range_exit_unread`, never $0. With a rate unread, `best_move` says so and never "Hold your assets in wallet".
3. **Two live sources, or no price.** A dollar price is used only when Bitflow's app pool list and CoinGecko agree within 3% and CoinGecko's figure was published under 180 seconds ago. sBTC is checked against Bitcoin's price, so an sBTC that strays from Bitcoin by more than that has no price rather than a wrong one. For sBTC (checked against Bitcoin) and STX the two sources are independent. For USDCx, USDh, stSTX and LEO, CoinGecko takes its figure from Bitflow's own markets, so there the check catches a frozen or broken feed, not a wrong Bitflow market. Without agreement the coin has no dollar figure, every figure that needs it is `null`, and `prices_unread` says why. That alone does not mark the run degraded: the amounts and positions were read. Tenero is not used: on 7 December 2026 its token feed was dead and its `price_usd` frozen about 57% above the market. CoinGecko is asked once per run; a throttled answer is a failed read.
4. **Graceful empty positions.** If the wallet has no position on a protocol (the read worked and found nothing), report "no position" and still show yield options. The skill is equally useful for someone with zero DeFi exposure.
5. **BigInt for all Clarity values.** HODLMM bin balances and Granite params are uint128. Parse with BigInt from big-endian hex, never use JavaScript Number for on-chain values above 2^53.
6. **30-second timeout on all fetches.** AbortController on every HTTP call. Report which source timed out in degraded status.
7. **No financial advice.** "Best Safe Move" is a data-driven comparison, not investment advice. Output includes the data used to reach the recommendation so the user can verify.

## Autonomous actions allowed

- Fetch public API data (Hiro, Bitflow, CoinGecko): always allowed
- Read on-chain contract state via `call_read_only_function`: always allowed
- Compute derived values (APY, break prices, opportunity cost): always allowed
- Output JSON report to stdout: always allowed

## Actions never performed

- Submit any transaction
- Spend STX or sBTC
- Write to any contract
- Store or transmit wallet private keys
- Cache stale prices between runs

## Output contract

Always return strict JSON:

```json
{
  "status": "ok | degraded | error",
  "wallet": "SP...",
  "what_you_have": {
    "sbtc": { "amount": 0.00165382, "usd": 112.41 },
    "stx": { "amount": 39.58, "usd": 8.54, "locked": 0 },
    "usdcx": { "amount": 0, "usd": 0 }
  },
  "zbg_positions": {
    "zest": { "has_position": false, "detail": "no supply position" },
    "granite": { "has_position": false, "state": "none", "detail": "No supply or loan on Granite" },
    "hodlmm": {
      "has_position": true,
      "pools": [
        {
          "pool_id": 1,
          "name": "sBTC-USDCx-10bps",
          "in_range": true,
          "active_bin": 510,
          "user_bins": { "min": 508, "max": 510, "count": 3 },
          "dlp_shares": "99661451",
          "holdings": { "token_x": "sbtc", "amount_x": 0.0005, "token_y": "usdcx", "amount_y": 52.75 },
          "estimated_value_usd": 110.50
        }
      ],
      "unread": []
    }
  },
  "smart_options": [
    {
      "protocol": "HODLMM",
      "pool": "sBTC-USDCx-10bps",
      "apy_pct": 17.72,
      "daily_usd": 0.054,
      "monthly_usd": 1.65,
      "gas_to_enter_stx": 0.05,
      "note": "Fee-based yield, varies with swap volume"
    }
  ],
  "best_move": {
    "recommendation": "Your sBTC is already deployed in HODLMM earning 17.72% APR. Position is in range.",
    "idle_capital_usd": 8.54,
    "opportunity_cost_daily_usd": 0.001
  },
  "break_prices": {
    "hodlmm_range_exit_low_usd": 58000,
    "hodlmm_range_exit_high_usd": 82000,
    "hodlmm_range_exit_pool": "sBTC-USDCx-10bps",
    "hodlmm_range_exit_unread": null,
    "granite_liquidation_usd": null,
    "current_sbtc_price_usd": 67987
  },
  "prices": { "sbtc": 67987, "stx": 0.2157, "usdcx": 0.99984, "usdh": 0.99512 },
  "prices_unread": [],
  "data_sources": ["hiro-balances", "checked-price-sbtc", "checked-price-stx", "checked-price-usdcx", "checked-price-usdh", "zest-on-chain", "granite-on-chain", "hodlmm-pool-1", "granite-apy", "bitflow-hodlmm-apr", "zest-apy", "hodlmm-bin-price-low", "hodlmm-bin-price-high"],
  "error": null
}
```
