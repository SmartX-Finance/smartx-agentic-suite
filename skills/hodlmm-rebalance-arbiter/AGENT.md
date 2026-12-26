---
name: hodlmm-rebalance-arbiter
skill: hodlmm-rebalance-arbiter
description: "Decision gate that synthesizes 2 independent signals into a single REBALANCE/BLOCKED/IN_RANGE/DEGRADED verdict for HODLMM LPs."
---

# hodlmm-rebalance-arbiter

## Purpose

The arbiter answers one question: **"Should I rebalance right now, or wait?"**

It consumes 2 signals: bin drift and sBTC peg health, and applies a priority matrix to produce a single verdict. This replaces the need for an LP to manually cross-reference independent skill outputs.

## Decision order

1. **Check data availability**: if any signal source returns ERROR, output DEGRADED. Never act on incomplete data. An out-of-range position whose pool TVL, 24h volume or price could not be read is an ERROR: the reason says it is out of range and names what could not be read. A figure that was not read is `null`, never 0.
2. **Check if rebalance is needed**: if bins are in range, output IN_RANGE regardless of other signals. Only a position whose bins hold the active bin is called in range.
3. **Out of range, a pool gate fails**: if TVL or 24h volume is under $10,000, or slippage is over 0.5%, output BLOCKED, saying the position is out of range, earns no fees, and which gate advises against rebalancing.
4. **Check for RED signals**: if sBTC reserve is RED, output BLOCKED with specific reason and retry_after timestamp.
5. **Reserve YELLOW**: output BLOCKED. A rebalance waits until the reserve reads GREEN, as the engine's rebalance does. `retry_after` is an hour ahead: YELLOW often passes on its own, as a withdrawal settles.
6. **All clear**: if no blockers remain, output REBALANCE.

## Guardrails

- **Read-only**: this skill never executes transactions, never constructs transaction payloads, never moves funds. It outputs a decision for the LP, or a planning skill such as `hodlmm-move-liquidity`, to act on.
- **Fail-safe default**: the default state is "do nothing." Missing data, malformed responses, stale data, and timeouts all push toward WAIT or DEGRADED, never toward REBALANCE.
- **Silence locks the gate**: you need 2 positive signals to unlock a REBALANCE decision. Any gap in data blocks action.
- **No credential access**: uses only public API endpoints. No wallet passwords, no private keys, no API keys.
- **30-second timeout**: all API calls abort after 30 seconds. Timeouts are treated as ERROR → DEGRADED.
- **Pool TVL gate**: ignores pools below $10,000 TVL to avoid decisions based on dust pool noise.
- **Volume gate**: requires $10,000+ 24h volume before recommending a rebalance. Low-volume pools are not worth the gas.
- **Slippage cap**: rebalance is blocked if the active bin's price, in dollars (the bin price times the quote coin's Bitflow price), deviates >0.5% from Bitflow's price for the base coin. With either price missing, slippage is unread and no "safe" verdict is given.

## Signal sources

| Signal | Data Source | Question Answered |
|--------|------------|-------------------|
| bin_guardian | Bitflow Quotes + App + User Positions APIs | Are my bins out of range? Is volume sufficient? Is slippage acceptable? |
| sbtc_reserve | sBTC Registry + mempool.space + Hiro Contract Reads | Is the sBTC peg healthy? Is the reserve fully backed? |

## Priority matrix

| bin_guardian | reserve | Decision |
|---|---|---|
| IN_RANGE | any | **IN_RANGE** |
| out of range, a pool gate fails | any | **BLOCKED** (out of range, rebalance not advised, with the gate) |
| REBALANCE | GREEN | **REBALANCE** |
| REBALANCE | YELLOW | **BLOCKED** (waits for GREEN) |
| REBALANCE | RED | **BLOCKED** |
| any ERROR | any | **DEGRADED** |

## Refusal conditions

The arbiter will refuse to recommend REBALANCE when:
- Any data source is unreachable (30s timeout)
- sBTC reserve reads RED: below 0.995 with recent payouts counted, or missing from the signers' address (`reserve_left_address: true`)
- Pool TVL is below $10,000
- 24h volume is below $10,000
- Price slippage exceeds 0.5%
- Wallet address format is invalid

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | REBALANCE or IN_RANGE: action clear |
| 1 | BLOCKED: safety signal preventing rebalance |
| 3 | DEGRADED or ERROR: data sources need attention |
