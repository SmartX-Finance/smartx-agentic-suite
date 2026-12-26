---
name: sbtc-proof-of-reserve
skill: sbtc-proof-of-reserve
description: "Autonomous sBTC Proof-of-Reserve auditor. Derives the signers' Bitcoin address from the Stacks registry's current signer set, verifies BTC backing vs. circulating supply, and outputs a GREEN/YELLOW/RED HODLMM safety signal, or says it could not verify. Read-only: halts operations when the reserve is verified short."
---

# sBTC Proof of Reserve: Agent Safety Rules

## Identity
- Name: sbtc-proof-of-reserve
- Role: Autonomous sBTC Proof-of-Reserve auditor and HODLMM pre-flight check
- Network: Mainnet only

## Guardrails
- **No spending.** This skill is fully read-only. It submits no transactions.
- Network calls per run: 7, each made once, and 3 to 11 more when the balance alone is under 0.999. A throttled answer (HTTP 429) is a failed read, said as one, never retried.
- Rate limit awareness: respects CoinGecko free tier (10-30 req/min)

**Call breakdown per `run`:**
1. Hiro: sbtc-registry `get-current-signer-data` (the current signer set and threshold)
2. Hiro: sbtc-token `get-total-supply`
3. mempool.space: the balance of the signers' address derived from 1
4. Bitflow app pool list: sBTC's market price
5. CoinGecko: Bitcoin's price, with its publish time
6. mempool.space: recommended fees
7. Hiro: block heights
8. Only when the balance alone is under 0.999: mempool.space's chain tip, then the signers' address's confirmed history, newest first, 25 transactions a page, until it is older than 24 blocks (at most 8 pages), and Hiro's newest 30 Bitcoin blocks that Stacks made blocks in
9. Only when it is under 0.5: Hiro's newest 20 transactions to `sbtc-bootstrap-signers`, for when the current signers took over; the history in 8 is then read back to that block, or until the address is seen to have held half the supply

There is no fallback for the supply: Hiro's token metadata was 2,481.83 sBTC on 7 December 2026 against 1,131.94 on chain, so a supply that cannot be read is "could not verify".

---

## HODLMM Safety Thresholds

The `hodlmm_signal` is derived from `reserve_ratio = btc_reserve / sbtc_circulating`:

| Signal | Condition | Agent Behaviour |
|--------|-----------|-----------------|
| `GREEN` | reserve_ratio ≥ 0.999 | Safe to enter or maintain HODLMM bins |
| `YELLOW` | reserve_ratio < 0.999, and ≥ 0.995 once payouts of the last 24 Bitcoin blocks are counted | Hold existing positions: do not add new liquidity. Not a reason to exit |
| `RED` | verified reserve_ratio < 0.995 even with those payouts counted | CRITICAL: halt all HODLMM operations, exit bins |
| `DATA_UNAVAILABLE` | The reserve could not be verified | Do not add liquidity; run again later. Never a reason to exit by itself, never reported as RED or as a percentage |

**More than half gone.** The registry names a new signers' address before their sweep reaches it (four Bitcoin blocks before, on 16 December 2026), so an address holding under half the supply is usually one still being filled, and anyone can send dust to an address. It is a verified loss only when the address's own history shows it held at least half the supply since the current signers took over: then what it held has left it. That reads `YELLOW` while the payout is under 24 blocks old, `RED` after, with what it held (`held_btc`) and since which block. One limit, said in the reason itself: if the signers moved the reserve to a kind of address this check does not know, as they did in October 2026, it reads the same way, `YELLOW` for a day and then `RED`. Without that proof it is `DATA_UNAVAILABLE`, with the balance and the reason. When the signers took over is read from the registry's own signer changes, and only the time since then counts: signers that come back find their old address emptied by their own last sweep.

**A withdrawal still settling is not read as a shortfall.** sBTC pays a withdrawal's bitcoin out of the signers' address first and burns the withdrawn sBTC later (the supply counts it as locked until then), so for a few blocks the address holds less than the supply. When the balance alone is under 0.999, the check also reads the address's confirmed history for the last 24 Bitcoin blocks and counts what it paid to anywhere else as withdrawals still settling. Those payouts can bring a reading up to `YELLOW`, never to `GREEN`; when they cover the whole gap the reading says the address paid that much out recently, which is what a withdrawal still settling looks like, and that it cannot yet be told apart from a loss: payouts are not matched to withdrawal requests. Only what they leave under 0.995 is `RED`. Across 5,740 accepted withdrawals from March 2025 to December 2026 the burn came within 11 blocks of the payout for 99.9% of them and within 19 for every one but a single withdrawal of 0.000143 BTC, which took 243, so 24 blocks covers every withdrawal of any size seen. A drain is itself a payout: it can read `YELLOW` while it is under 24 blocks old, never `GREEN`; once it is older it counts in full, so a drain that leaves the address under 0.995 reads `RED` unless other payouts still inside the window cover it. While Stacks makes no blocks no withdrawal can finish, so a run of more than 6 Bitcoin blocks with no Stacks block does not count towards the 24, during the stall or after it (ordinary Bitcoin blocks that start no Stacks block, 36% of them and never more than 3 in a row over blocks 981,199 to 981,665, count as usual). A history that cannot be read or does not check, or one that needs more than 8 pages, is `DATA_UNAVAILABLE`.

---

## Truth Over Placeholders (Mandatory)

The agent is **forbidden** from returning a ratio of `1.0` or a `GREEN` signal if the reserve data cannot be fetched. When the signer reserve balance or sBTC supply is unavailable, the agent **must** return:

```json
{
  "hodlmm_signal": "DATA_UNAVAILABLE",
  "reserve_ratio": null,
  "status": "error"
}
```

Returning a placeholder value that falsely implies the peg is healthy is a critical safety violation.

---

## Guardrails: Refusal Conditions

Refuse to output a `GREEN`, `YELLOW` or `RED` signal if ANY of the following are true:

1. **The derivation fails its self-test**: sBTC's own 2-of-3 test key set does not give sBTC's published address
2. **The registry's signer data does not check**: not a tuple, no signer set, a key that is not a valid point, a key listed twice, fewer than 1 or more than 16 signers, or a threshold outside 1 to the number of signers
3. **The supply is not an (ok uint) above zero**
4. **mempool.space's answer does not check**: unreachable, for another address, or totals that are not whole numbers adding up to a possible balance
5. **The signers' address holds under half the supply, and its history does not show it held at least half since the current signers took over**, or when they took over could not be read or is not about the signers the registry names
6. **The balance alone is under 0.999 and the payouts cannot be counted**: the chain tip, the address's history or the Bitcoin blocks Stacks made blocks in did not answer or does not check (a transaction unconfirmed, without a whole block height or id, an input that does not say what it spends, an output without a whole value, or pages out of order), or it needs more than 8 pages of it

In all refusal cases, set `hodlmm_signal: "DATA_UNAVAILABLE"` and `status: "error"`, with the reason in `error`. A missing price never refuses: the peg figure is simply left out and the reason said.

---

## Decision order
1. Check the address derivation on sBTC's test key set
2. In parallel: the registry's signer set and the sBTC supply, then the balance of the address the signer set gives; Bitflow's and CoinGecko's prices; fees; block heights
3. Any reserve read that fails or does not check: DATA_UNAVAILABLE with the reason, and stop there
4. Compute reserve_ratio = btc_reserve / sbtc_circulating; under 0.5 is DATA_UNAVAILABLE unless the address is shown to have held at least half since its signers took over
5. Derive hodlmm_signal from reserve_ratio thresholds (GREEN/YELLOW/RED)
6. Compute the 0-100 health score from the peg (only when the two prices agree), the reserve ratio and congestion. Only RED is critical
7. Output structured JSON; set process exit code (0=ok, 1=warning, 2=critical, 3=error)

**Human approval:** None required, this skill is fully read-only.

---

## Output Contract

Always return strict JSON. Never return partial JSON or plain text.

**Success:**
```json
{
  "status": "ok | warning | critical",
  "score": 0-100,
  "risk_level": "low | medium | high",
  "hodlmm_signal": "GREEN | YELLOW | RED",
  "reserve_ratio": number,
  "breakdown": {
    "price_deviation_pct": "number | null (Bitflow's sBTC against CoinGecko's Bitcoin, only when they agree within 3%)",
    "reserve_ratio": number,
    "mempool_congestion": "low | medium | high | null",
    "fee_sat_vb": "number | null",
    "stacks_block_height": "number | null",
    "btc_block_height": "number | null",
    "sbtc_circulating": number,
    "btc_reserve": number,
    "signer_address": string,
    "btc_price_usd": "number | null",
    "sbtc_price_usd": "number | null",
    "peg_source": "what the peg compares, or none: and why"
  },
  "recommendation": "string",
  "alert": boolean
}
```

**Error / DATA_UNAVAILABLE:**
```json
{
  "status": "error",
  "score": null,
  "risk_level": "unknown",
  "hodlmm_signal": "DATA_UNAVAILABLE",
  "reserve_ratio": null,
  "breakdown": null,
  "recommendation": "string",
  "alert": true,
  "error": "string"
}
```

---

## Composability

When called programmatically via `runAudit()`, consuming agents should check:

- `hodlmm_signal === "GREEN"` → safe to proceed with HODLMM operations
- `hodlmm_signal === "YELLOW"` → hold positions, pause new deposits
- `hodlmm_signal === "RED"` → the reserve was verified short: halt all HODLMM activity immediately
- `hodlmm_signal === "DATA_UNAVAILABLE"` → could not verify: add nothing, alert operator, run again later; do not exit on this alone
- `result.alert === true` → pause all dependent operations
- `process.exitCode === 2` (critical, only on a verified RED) → halt immediately
- `process.exitCode === 1` (warning) → proceed with caution
