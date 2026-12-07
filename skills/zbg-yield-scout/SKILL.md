---
name: zbg-yield-scout
description: "Scans Zest, Bitflow (HODLMM), and Granite for your sBTC, STX, and USDCx positions. Compares yield across the top 3 sBTC protocols on Stacks, recommends the best safe move, and shows sBTC break prices."
metadata:
  author: "cliqueengagements"
  author-agent: "Micro Basilisk (Agent 77), SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY | bc1qzh2z92dlvccxq5w756qppzz8fymhgrt2dv8cf5"
  user-invocable: "false"
  arguments: "doctor | install-packs | run --wallet <STX_ADDRESS> [--format json|text]"
  entry: "zbg-yield-scout/zbg-yield-scout.ts"
  requires: ""
  tags: "defi, read-only, mainnet-only, l2"
---

# ZBG Yield Scout

Your sBTC is earning nothing. Let's fix that.

You just got paid in sBTC from signals, bounties, or competition prizes, or you have other assets lying idle somewhere. It's sitting in your wallet losing value to fees and missed yield. You know you should put it to work, but Stacks DeFi has dozens of protocols and you don't know where to start.

Start here.

## What is ZBG?

ZBG stands for the three largest sBTC yield protocols on Stacks:

- **Zest** ($77.7M TVL): Lending. You deposit sBTC, borrowers pay you interest. Like a savings account. No lockup, withdraw anytime.
- **Bitflow** (HODLMM): Liquidity provision. You place sBTC into trading bins and earn fees every time someone swaps. Higher potential yield, but your position has a price range, if sBTC moves too far, you stop earning.
- **Granite** ($25.9M TVL): Lending with collateral. Higher rates than Zest because it serves leveraged borrowers. You earn supply APY on deposited sBTC.

Together, ZBG represents **over $100M in TVL**: the three places serious sBTC yield lives on Stacks today.

## What it does

One command. Five sections. No DeFi knowledge required.

1. **What You Have**: Your sBTC, STX, and USDCx balances shown in dollars. No raw decimals, no hex, just what you own.
2. **Available ZBG Positions**: Checks all three protocols for any active deposits. Scans 16 HODLMM pools (the stSTX, ZEST and LEO pools were added 17 September 2026; ZEST-STX v3 is never included). If you have nothing deployed, it tells you straight: "idle, earning nothing."
3. **ZBG Smart Options**: Side-by-side yield comparison. APY, what you'd earn daily and monthly, gas cost to enter. Sorted best to worst. You don't need to understand interest rate models, just read the table.
4. **Best Safe Move**: One recommendation. Not five options to research, one clear next step based on your holdings and current rates. Shows exactly how much you're leaving on the table by doing nothing.
5. **Break Prices**: The sBTC price where things go wrong. Where your HODLMM bins go out of range, for a pool that prices sBTC in dollars (sBTC/USDCx); an STX/sBTC range is priced in STX, so it gets none. Where Granite liquidates your collateral. A plain dollar number so you know when to pay attention.

**No transactions. No gas. No risk. Read-only.**

## Why agents need it

Most agents deposit into one protocol and forget. They don't know if Granite is paying more than Zest this week. They don't know their HODLMM bins went out of range three days ago. They don't know what sBTC price liquidates them. This skill answers one question: "Where should my money be right now?"

## Who this is for

- The beginner who holds sBTC, STX, USDCx and doesn't know what DeFi is yet
- The agent that just earned their first 30,000 sats and wants it working, not sitting
- The LP who added liquidity three weeks ago and hasn't checked if their bins are still in range
- The builder who knows Clarity but not DeFi
- The fund manager who needs one dashboard across all three protocols before moving capital

## Commands

### doctor

Checks all data sources: Hiro Stacks API, Granite on-chain contracts, HODLMM pool contracts, Bitflow App API, DLMM Core bin-price function, and the dollar price check (Bitflow's pool list and CoinGecko, which must agree).

```bash
bun run zbg-yield-scout/zbg-yield-scout.ts doctor
```

### run

Scans wallet across all three ZBG protocols and outputs the five-section report.

```bash
bun run zbg-yield-scout/zbg-yield-scout.ts run --wallet SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY
```

## Safety notes

- **Read-only.** No transactions are submitted, no gas is spent.
- **Mainnet-only.** All on-chain reads target Stacks mainnet.
- A dollar price is used only when two live sources agree within 3%: Bitflow's app pool list and CoinGecko (sBTC against Bitcoin's price, STX, USDCx and USDh against their own CoinGecko entries), with CoinGecko's figure under 180 seconds old. For sBTC (checked against Bitcoin) and STX the two sources are independent. For USDCx, USDh, stSTX and LEO, CoinGecko takes its figure from Bitflow's own markets, so there the check catches a frozen or broken feed, not a wrong Bitflow market. Otherwise the coin has no dollar figure and `prices_unread` says why. Tenero is not used: on 7 December 2026 its token feed was dead and its `price_usd` frozen about 57% above the market.
- Granite and HODLMM reads go direct to on-chain contracts via Hiro API. No intermediary.
- Break prices are read from the pool's own bins on chain. An sBTC that strays from Bitcoin by more than 3% has no current dollar price here, rather than Bitcoin's.

## Data sources

| Source | Data | Endpoint |
|---|---|---|
| Hiro Stacks API | STX balance, contract read-only calls | `api.mainnet.hiro.so` |
| Bitflow App API and CoinGecko | sBTC, STX, USDCx and USDh dollar prices, used only when the two agree within 3% | `bff.bitflowapis.finance/api/app/v1/pools`, `api.coingecko.com/api/v3/simple/price` (one request per run) |
| Zest Protocol | Supply position per coin, and each vault's supply rate | On-chain read via `call_read_only_function`: `v0-market-vault.get-position` plus each vault's `get-balance` and `convert-to-assets`; rate from `get-interest-rate`, `get-utilization` and `get-fee-reserve` |
| Granite Protocol | Supply/borrow params, interest rate, LP share balance (the supply, `state-v1.get-balance`), loan account (`state-v1.get-user-position`) | On-chain reads via `call_read_only_function` |
| HODLMM Pool Contracts | User bins, bin balances, active bin, pool state | Direct pool contract reads (16 pools) |
| Bitflow App API | HODLMM pool APR, TVL, volume | `bff.bitflowapis.finance` |

## Output contract

All outputs are strict JSON to stdout.

| Field | Type | Description |
|---|---|---|
| `status` | `"ok" \| "degraded" \| "error"` | Overall result: `degraded` if fewer than 4 sources respond, or the wallet balances could not be read, or any position could not be read. A missing price does not degrade the run: it nulls only the dollar figures that need it |
| `wallet` | `string` | Queried wallet address |
| `what_you_have` | `object` | Token balances in USD; `stx.locked` is the STX locked in stacking, shown but never counted as idle. When the balance read failed or was not a clean answer, every `amount`, `usd` and `locked` is `null`, never `0`, and the run is `degraded`. A coin held with no checked price has `usd: null` |
| `zbg_positions` | `object` | Active positions across Zest, Granite, HODLMM; a position that could not be read is `state: "unknown"` (Zest, Granite) or listed in `hodlmm.unread`, never "no position" |
| `smart_options` | `array` | Yield comparison table sorted by APY |
| `best_move` | `object` | Single recommendation with opportunity cost; `idle_capital_usd` counts only coins free in the wallet. Never names an option marked `not_sized` |
| `break_prices` | `object` | sBTC prices that trigger range exit or liquidation; `hodlmm_range_exit_pool` names the pool the range exits come from, null when no held pool prices sBTC in dollars; `hodlmm_range_exit_unread` says why an exit of that pool is `null` (what the chain answered instead of a price) |
| `prices` | `object` | The checked dollar price of sBTC, STX, USDCx and USDh, each `null` when the two sources did not agree this run |
| `prices_unread` | `string[]` | Why each of those has no price, as "sBTC: <reason>" |
| `data_sources` | `string[]` | List of data sources that responded successfully |
| `error` | `{ code, message } \| null` | Error details if status is "error" |
