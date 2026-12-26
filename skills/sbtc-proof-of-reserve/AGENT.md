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
- Network calls per run: 7, each made once. When the balance alone is under 0.999, 2 to 10 more (item 8: the chain tip and Stacks' Bitcoin blocks, then 1 to 8 pages of history, or none when either of the first two fails). When it is under 0.5, 1 to 14 more (item 9: 1 to 4 pages of signer changes first, then either item 8's 2 to 10, or at most 1 for the earlier address). So 7 to 21 in all. A throttled answer (HTTP 429) is a failed read, said as one, never retried.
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
9. Only when it is under 0.5, before 8: Hiro's transactions to `sbtc-bootstrap-signers`, 50 a page, all of them (at most 4 pages), for when the current signers took over and whether they were in charge before. If that does not show the reserve reached the address, 8 is not read: mempool.space's balance of the address the signers used before it is, to say where the reserve is

There is no fallback for the supply: Hiro's token metadata was 2,481.83 sBTC on 7 December 2026 against 1,131.94 on chain, so a supply that cannot be read is "could not verify".

---

## HODLMM Safety Thresholds

The `hodlmm_signal` is derived from `reserve_ratio = btc_reserve / sbtc_circulating`:

| Signal | Condition | Agent Behaviour |
|--------|-----------|-----------------|
| `GREEN` | reserve_ratio ≥ 0.999 | Safe to enter or maintain HODLMM bins |
| `YELLOW` | reserve_ratio < 0.999, and ≥ 0.995 once payouts of the last 24 Bitcoin blocks are counted, or those payouts are too many to count | Hold existing positions: do not add new liquidity. Not a reason to exit |
| `RED`, `reserve_left_address: false` | reserve_ratio < 0.995 even with those payouts counted: verified below its backing | CRITICAL: add nothing, exit bins |
| `RED`, `reserve_left_address: true` | reserve_ratio < 0.5 at an address the reserve is known to have reached: missing from its address, gone or moved | CRITICAL: add nothing. Not by itself a reason to exit: look for word from sBTC on where its reserve is |
| `DATA_UNAVAILABLE` | The reserve could not be verified | Do not add liquidity; run again later, unless the reason says the skill needs updating. Never a reason to exit by itself, never reported as RED or as a percentage |

Every share of the reserve in the reason is cut, never rounded up, so a share under a line is never said as on it: 99.4996% is said as "99.49%", beside `RED`. The peg deviation beside it is a market gap, not a share of the reserve, and is rounded to two decimals.

**More than half gone.** The registry names a new signers' address before their sweep reaches it (four Bitcoin blocks before, on 16 December 2026), so an address holding under half the supply is usually one still being filled, and anyone can send dust to an address. It is a finding only when the reserve is known to have reached the address: the address has received at least half the supply in all, and its signers have been in charge once only (signers that come back find their old address emptied by their own last sweep). Both are lasting facts, so no later payment to the address makes that reading fade into "could not verify". It reads `YELLOW` while the payout is under 24 Bitcoin blocks old (about four hours), `RED` after, with `reserve_left_address: true` and the block its signers took over at.

**What a missing reserve does not prove.** If the signers move the reserve to a kind of address this check does not know without changing their set, as they did in October 2026, it reads the same way, `YELLOW` for those four hours and then `RED`. The check cannot tell that from a loss, so with `reserve_left_address: true` it says both, and never advises an exit: add nothing, and look for word from sBTC on where its reserve is. When at least 1% of the supply is still at the address, the reason says some is still there and that the signers left none behind when they moved it in October 2026, so a move explains it less well. The advice does not change: a part left behind is no proof of a loss either.

Without proof that the reserve had reached the address, it is `DATA_UNAVAILABLE`, with the balance and the reason, and when the address the signers used before it can be derived, whether the reserve is still there. If neither address holds it, the reason says so: the reserve is gone or at a kind of address this check does not know, and it is still not read either way. Two cases stay there and never read `RED`: signers who changed to a new set and then emptied the old address elsewhere, and more than 200 transactions to the signers' contract, which anyone can send, so a list of its changes too long to read whole is said as that. Running again cannot cure that one, since the list only grows (11 transactions in December 2026): the reason says the skill needs updating, and the recommendation does not say to run the check again later. Every other reason says to run the check again later. Some of those may not pass by waiting either, such as signers who came back to a set that was in charge before, signers who emptied their old address elsewhere, or a derivation that fails its self-test. A reason that keeps coming back needs a person to look at it; it is still not a reason to exit.

**A withdrawal still settling is not read as a shortfall.** sBTC pays a withdrawal's bitcoin out of the signers' address first and burns the withdrawn sBTC later (the supply counts it as locked until then), so for a few blocks the address holds less than the supply. When the balance alone is under 0.999, the check also reads the address's confirmed history for the last 24 Bitcoin blocks and counts what it paid to anywhere else as withdrawals still settling. Those payouts can bring a reading up to `YELLOW`, never to `GREEN`; when they cover the whole gap the reading says the address paid that much out recently, which is what a withdrawal still settling looks like, and that it cannot yet be told apart from a loss: payouts are not matched to withdrawal requests. Only what they leave under 0.995 is `RED`. Across 5,740 accepted withdrawals from March 2025 to December 2026 the burn came within 11 blocks of the payout for 99.9% of them and within 19 for every one but a single withdrawal of 0.000143 BTC, which took 243, so 24 blocks covers every withdrawal of any size seen. A drain is itself a payout: it can read `YELLOW` while it is under 24 blocks old, never `GREEN`; once it is older it counts in full, so a drain that leaves the address under 0.995 reads `RED` unless other payouts still inside the window cover it or its transactions are too many to count (below). While Stacks makes no blocks no withdrawal can finish, so a run of more than 6 Bitcoin blocks with no Stacks block does not count towards the 24, during the stall or after it (ordinary Bitcoin blocks that start no Stacks block, 36% of them and never more than 3 in a row over blocks 981,199 to 981,665, count as usual). A history that cannot be read or does not check is `DATA_UNAVAILABLE`. When the window holds more transactions than the 200 this check reads, the payouts may not all be counted, so the gap reads `YELLOW`, and the reason says so. Anyone can send the address that many small payments, so they can hold a loss at `YELLOW` for as long as they keep coming: a `YELLOW` with that reason is no sign that the reserve is safe.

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
5. **The signers' address holds under half the supply, and the reserve is not known to have reached it**: it has received less than half the supply in all, or its signers were in charge before, or the signers' changes could not be read whole or are not about the signers the registry names
6. **The balance alone is under 0.999 and the payouts cannot be counted**: the chain tip, the address's history or the Bitcoin blocks Stacks made blocks in did not answer or does not check (a transaction unconfirmed, without a whole block height or id, an input that does not say what it spends, an output without a whole value, pages out of order, the same page given twice, or fewer transactions than the address has). A transaction listed twice is counted once. More than 8 pages of history in the window is not a refusal: the gap reads `YELLOW`, saying the payouts may not all be counted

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
    "reserve_left_address": "boolean (true only on a RED or YELLOW where the reserve had reached the address and over half has left: gone, or moved)",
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
- `hodlmm_signal === "RED"` → the reserve was verified short, or with `breakdown.reserve_left_address === true` missing from its address: halt all HODLMM activity immediately. Exit only on the first: a missing reserve may only have moved, so find out which
- `hodlmm_signal === "DATA_UNAVAILABLE"` → could not verify: add nothing, alert operator, run again later (unless `error` says the skill needs updating); do not exit on this alone
- `result.alert === true` → pause all dependent operations
- `process.exitCode === 2` (critical: any `RED`, a missing reserve included) → halt immediately, which means add nothing; whether to leave is the line on `RED` above
- `process.exitCode === 1` (warning: `YELLOW`, or `GREEN` with a score under 80 on the peg or fees) → read `hodlmm_signal` and follow its line above; on `YELLOW` add nothing
