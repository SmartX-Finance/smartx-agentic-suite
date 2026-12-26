---
name: sbtc-proof-of-reserve
description: "Real-time sBTC Proof-of-Reserve auditor. Derives the signers' Bitcoin address from the Stacks registry's current signer set, verifies on-chain BTC backing vs. circulating supply, and outputs a GREEN/YELLOW/RED HODLMM safety signal alongside a 0-100 health score, or says plainly that it could not verify. The standard pre-flight check for any agent operating in the Bitflow ecosystem."
metadata:
  author: "cliqueengagements"
  author-agent: "Micro Basilisk (Agent 77), SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY | bc1qzh2z92dlvccxq5w756qppzz8fymhgrt2dv8cf5"
  user-invocable: "true"
  arguments: "doctor | install-packs | run [--threshold <0-100>]"
  entry: "sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts"
  requires: ""
  tags: "defi, read-only, mainnet-only, l1, l2, infrastructure"
---

# sBTC Proof of Reserve

**The Standard Security Layer for sBTC HODLMM Liquidity.**

A professional-grade, read-only Proof-of-Reserve auditor that provides real-time cross-chain verification of sBTC backing. Designed to be the pre-flight check for any autonomous agent engaging in Bitflow HODLMM yield strategies, and importable as a shared security module across the entire bff-skills ecosystem.

> **Mainnet only.** All endpoints target Bitcoin and Stacks mainnet production infrastructure.

---

## What it does

Derives the address that holds sBTC's bitcoin from the Stacks registry's current signer set (no hardcoding), queries the confirmed BTC balance at that address via mempool.space, fetches total circulating sBTC supply from the `sbtc-token` contract, and computes a live reserve ratio. Outputs a `GREEN`/`YELLOW`/`RED`/`DATA_UNAVAILABLE` HODLMM safety signal and a 0-100 peg health score as structured JSON. The `runAudit()` export makes it importable as a shared security module by any other skill.

---

## Why agents need it

HODLMM bins concentrate liquidity into tight price ranges. If sBTC lost its peg, trades against a pool would leave its LPs holding more of the coin that fell. This skill gives autonomous agents a real-time, trustless answer to "Is sBTC fully backed right now?" before any HODLMM deposit, rebalance, or yield action: acting as a circuit breaker that halts operations when the peg is structurally under-collateralized.

---

## Safety notes

- **Read-only.** No transactions are submitted. No funds are moved.
- **Mainnet only.** All endpoints target Bitcoin and Stacks mainnet production infrastructure.
- Returns `DATA_UNAVAILABLE` when the reserve cannot be verified: a source that does not answer, an answer that does not check, or an address holding under half the supply that the reserve is not known to have reached (which is what an address looks like while the signers move the reserve to it). That is never `GREEN`, and never `RED`, a percentage or advice to exit either: it says it could not verify, and why.
- Refuses to output `GREEN`, `YELLOW` or `RED` unless the signer set, the BTC balance and the sBTC supply were all read and checked.
- Prices are used only for the peg figure beside the reserve: the reserve ratio is computed from on-chain data only.

---

## Why This Skill Exists

HODLMM bins concentrate liquidity into tight price ranges. If sBTC lost its peg through a reserve shortfall, trades against a pool would leave its LPs holding more of the coin that fell. When this skill was written, no other skill in the ecosystem monitored peg health as a standalone signal.

This oracle solves that by answering one question before any HODLMM action: **"Is sBTC fully backed right now?"**

---

## The "Golden Chain": Trustless Verification in 4 Steps

This skill achieves trustless, on-chain verification without relying on any third-party oracle or price feed for its core reserve check:

```
1. Registry Sync     →  Read the current signer set and threshold from sbtc-registry (get-current-signer-data)
2. Taproot Derivation →  Build the signers' address as sBTC does: each key moved along m/0/0, an m-of-n script,
                         one script leaf under sBTC's unspendable internal key
3. L1 Reserve Audit  →  Query confirmed BTC balance at that address (mempool.space)
4. L2 Supply Audit   →  Read circulating sBTC from sbtc-token get-total-supply, an (ok uint)
```

The reserve ratio `btc_reserve / sbtc_circulating` is computed from live on-chain data, not a price feed, not an estimate.

**Why the signer set and not the aggregate key.** Since sBTC signer release 1.4.0 (Bitcoin block 972,295, October 2026) the signers hold the reserve at a script-path address built from the registry's signer set. The registry's aggregate key still names the older single-key address, which the signers emptied on 20 October 2026; reading it reported 0 BTC against a fully backed sBTC. Before any balance is read, the derivation is run on sBTC's own 2-of-3 test key set and must give sBTC's published address for it.

---

## HODLMM Safety Signal

The core output for agents is the `hodlmm_signal` field:

| Signal | Condition | Action |
|--------|-----------|--------|
| `GREEN` | reserve_ratio ≥ 0.999 | Safe to enter or maintain HODLMM bins |
| `YELLOW` | reserve_ratio < 0.999, and ≥ 0.995 once payouts of the last 24 Bitcoin blocks are counted, or those payouts are too many to count | Monitor closely: do not add new liquidity. Not a reason to exit |
| `RED`, `reserve_left_address: false` | reserve_ratio < 0.995 even with those payouts counted: verified below its backing | CRITICAL: add nothing, exit bins |
| `RED`, `reserve_left_address: true` | reserve_ratio < 0.5 at an address the reserve is known to have reached: missing from its address, gone or moved | CRITICAL: add nothing. Not by itself a reason to exit: look for word from sBTC on where its reserve is |
| `DATA_UNAVAILABLE` | The reserve could not be verified (the reason is in `error` and `recommendation`) | Do not add liquidity; run again later, unless the reason says the skill needs updating. Not a finding that sBTC is unbacked, and not a reason to exit |

A `GREEN` signal means every sBTC in circulation is backed by at least 0.999 BTC on-chain. A `RED` means the reserve was read, checked, and either found short, so LP positions are at risk, or, with `reserve_left_address: true`, found missing from its address: gone, or moved to a kind of address this check does not know. Only `RED` makes `status` critical, and either kind does; the peg and fees only move the score. Critical means add nothing: only a reserve verified below its backing means leave, as the table says. "Fully backed" is said only at 1.0 or more; between 0.999 and 1.0 the reading says "backed within 0.1%". Every share of the reserve in the reason is cut, never rounded up, so a share under a line is never said as on it: 99.4996% is said as "99.49%", beside `RED`. The peg deviation beside it is a market gap, not a share of the reserve, and is rounded to two decimals.

**A withdrawal still settling is not read as a shortfall.** sBTC pays a withdrawal's bitcoin out of the signers' address first and burns the withdrawn sBTC later (the supply counts it as locked until then), so for a few blocks the address holds less than the supply. When the balance alone is under 0.999, the check also reads the address's confirmed history for the last 24 Bitcoin blocks and counts what it paid to anywhere else as withdrawals still settling. Those payouts can bring a reading up to `YELLOW`, never to `GREEN`; when they cover the whole gap the reading says the address paid that much out recently, which is what a withdrawal still settling looks like, and that it cannot yet be told apart from a loss: payouts are not matched to withdrawal requests. Only what they leave under 0.995 is `RED`. Across 5,740 accepted withdrawals from March 2025 to December 2026 the burn came within 11 blocks of the payout for 99.9% of them and within 19 for every one but a single withdrawal of 0.000143 BTC, which took 243, so 24 blocks covers every withdrawal of any size seen. A drain is itself a payout: it can read `YELLOW` while it is under 24 blocks old, never `GREEN`; once it is older it counts in full, so a drain that leaves the address under 0.995 reads `RED` unless other payouts still inside the window cover it or its transactions are too many to count (below). While Stacks makes no blocks no withdrawal can finish, so a run of more than 6 Bitcoin blocks with no Stacks block does not count towards the 24, during the stall or after it (ordinary Bitcoin blocks that start no Stacks block, 36% of them and never more than 3 in a row over blocks 981,199 to 981,665, count as usual). A history that cannot be read or does not check is `DATA_UNAVAILABLE`. When the window holds more transactions than the 200 this check reads, the payouts may not all be counted, so the gap reads `YELLOW`, and the reason says so. Anyone can send the address that many small payments, so they can hold a loss at `YELLOW` for as long as they keep coming: a `YELLOW` with that reason is no sign that the reserve is safe.

**More than half gone.** The registry names a new signers' address before their sweep reaches it (four Bitcoin blocks before, on 16 December 2026), so an address holding under half the supply is usually one still being filled, and anyone can send dust to an address. It is a finding only when the reserve is known to have reached the address: the address has received at least half the supply in all, and its signers have been in charge once only (signers that come back find their old address emptied by their own last sweep). Both are lasting facts, so no later payment to the address makes that reading fade into "could not verify". It reads `YELLOW` while the payout is under 24 Bitcoin blocks old (about four hours), `RED` after, with `reserve_left_address: true` and the block its signers took over at.

**What a missing reserve does not prove.** If the signers move the reserve to a kind of address this check does not know without changing their set, as they did in October 2026, it reads the same way, `YELLOW` for those four hours and then `RED`. The check cannot tell that from a loss, so with `reserve_left_address: true` it says both, and never advises an exit: add nothing, and look for word from sBTC on where its reserve is. When at least 1% of the supply is still at the address, the reason says some is still there and that the signers left none behind when they moved it in October 2026, so a move explains it less well. The advice does not change: a part left behind is no proof of a loss either.

Without proof that the reserve had reached the address, it is `DATA_UNAVAILABLE`, with the balance and the reason, and when the address the signers used before it can be derived, whether the reserve is still there. If neither address holds it, the reason says so: the reserve is gone or at a kind of address this check does not know, and it is still not read either way. Two cases stay there and never read `RED`: signers who changed to a new set and then emptied the old address elsewhere, and more than 200 transactions to the signers' contract, which anyone can send, so a list of its changes too long to read whole is said as that. Running again cannot cure that one, since the list only grows (11 transactions in December 2026): the reason says the skill needs updating, and the recommendation does not say to run the check again later. Every other reason says to run the check again later. Some of those may not pass by waiting either, such as signers who came back to a set that was in charge before, signers who emptied their old address elsewhere, or a derivation that fails its self-test. A reason that keeps coming back needs a person to look at it; it is still not a reason to exit.

**The peg figure.** `price_deviation_pct` compares Bitflow's sBTC market price with CoinGecko's Bitcoin price. It exists only when the two agree within 3% and CoinGecko's figure is under 180 seconds old (the rule the scout and the engine use), so it reads a small market gap, never a de-peg: past 3% there is no figure, `peg_source` says why, and nothing is penalised. The reserve ratio is the backing measure.

---

## Output contract

```json
{
  "status": "ok | warning | critical | error",
  "score": 100,
  "risk_level": "low | medium | high | unknown",
  "hodlmm_signal": "GREEN | YELLOW | RED | DATA_UNAVAILABLE",
  "reserve_ratio": 1.0000004,
  "breakdown": {
    "price_deviation_pct": 0.016,
    "reserve_ratio": 1.0000004,
    "mempool_congestion": "low",
    "fee_sat_vb": 3,
    "stacks_block_height": 9667082,
    "btc_block_height": 979163,
    "sbtc_circulating": 1131.93859713,
    "btc_reserve": 1131.9390533,
    "signer_address": "bc1psptt20t7g8u0sz629k4y27c8lqd3kh6zqds4937s2hxecl7d7afsrhteyx",
    "reserve_left_address": false,
    "btc_price_usd": 48539,
    "sbtc_price_usd": 48547,
    "peg_source": "Bitflow's sBTC price against CoinGecko's Bitcoin price, agreeing within 3%"
  },
  "recommendation": "sBTC is fully backed: 1,131.9390533 BTC at the signers' address bc1psptt... against 1,131.93859713 sBTC in circulation. Peg is healthy. HODLMM entry is safe.",
  "alert": false
}
```

Every figure in `breakdown` that was not read is `null`, never 0. `reserve_left_address` is `true` only when the address holds under half the supply and the reserve is known to have reached it: it has left. When the reserve could not be verified, `score`, `reserve_ratio` and `breakdown` are `null`, `status` is `error`, and `error` holds the reason.

---

## Use Cases

### 1. Standalone CLI: Instant Health Check

Run directly to get a live peg snapshot:

```bash
bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts run
```

With a custom alert threshold:

```bash
bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts run --threshold 90
```

Exit codes: `0` = healthy, `1` = warning, `2` = critical (any `RED`, a reserve only missing from its address included: add nothing, and the signal table says which `RED` means leave), `3` = error (could not verify: not a reason to leave).

---

### 2. Imported Module: Shared Security Layer

Any other skill can import `runAudit()` directly:

```ts
import { runAudit } from "../sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts"

const audit = await runAudit()

if (audit.hodlmm_signal !== "GREEN") {
  console.log(`Reserve ${audit.hodlmm_signal}: skipping operation`)
  process.exit(1)
}
```

This is the recommended pattern for any skill that touches sBTC liquidity.

---

### 3. Pre-Flight Check Before HODLMM Rebalance

Pair with `hodlmm-bin-guardian` to gate all rebalance decisions behind a live reserve check:

```bash
# Step 1: Verify sBTC reserve is healthy
SIGNAL=$(bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts run | jq -r .hodlmm_signal)

if [ "$SIGNAL" != "GREEN" ]; then
  echo "Reserve signal: $SIGNAL, rebalance blocked"
  exit 1
fi

# Step 2: Safe to proceed, check bin position
bun run hodlmm-bin-guardian/hodlmm-bin-guardian.ts run
```

---

### 4. Pre-Flight Check Before Bitflow Deposit

Gate any `bitflow:hodlmm-deposit` call:

```ts
import { runAudit } from "../sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts"

const audit = await runAudit()
if (audit.hodlmm_signal !== "GREEN") {
  throw new Error(`sBTC reserve not verified healthy (${audit.hodlmm_signal}): deposit blocked`)
}
// proceed with deposit
```

---

### 5. Composable Agent Pipeline

Any agent in the bff-skills ecosystem can wire this oracle into a decision tree:

```ts
import { runAudit } from "../sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts"

const { hodlmm_signal, score, reserve_ratio, breakdown } = await runAudit()

switch (hodlmm_signal) {
  case "GREEN":
    // full yield strategy: enter bins, compound rewards
    break
  case "YELLOW":
    // hold existing position, pause new deposits
    break
  case "RED":
    if (breakdown?.reserve_left_address) {
      // missing from its address, gone or moved: add nothing, alert operator, find out which; not a reason to exit
    } else {
      // verified short: emergency exit, close bins, alert operator
    }
    break
  case "DATA_UNAVAILABLE":
    // could not verify: add nothing, alert operator, run again later (unless the reason says the skill needs updating); not a reason to exit
    break
}
```

---

## Pairing With hodlmm-bin-guardian

| Skill | Role |
|-------|------|
| `sbtc-proof-of-reserve` | **Security layer**: verifies sBTC is fully backed before any action |
| `hodlmm-bin-guardian` | **Position layer**: checks if LP bins are in the active earning range |

Used together, these two skills cover both risk vectors for HODLMM LPs:
- **Asset risk** (is sBTC safe?) → `sbtc-proof-of-reserve`
- **Position risk** (are my bins earning?) → `hodlmm-bin-guardian`

Neither skill replaces the other. Run the oracle first, then the guardian.

---

## Data Sources

| Source | Data | Endpoint |
|--------|------|----------|
| Hiro Stacks API | sBTC circulating supply, the registry's current signer set, block heights; under 0.999 the Bitcoin blocks Stacks made blocks in, and under 0.5 when the signers last changed | `api.mainnet.hiro.so` |
| mempool.space | BTC balance at the signers' address, and under 0.999 its chain tip and its last 24 blocks of confirmed history; under 0.5, sometimes, the balance at the address the signers used before; fee environment | `mempool.space/api` |
| Bitflow app pool list | sBTC's market price, for the peg figure | `bff.bitflowapis.finance` |
| CoinGecko | Bitcoin's price, which Bitflow's sBTC price must agree with | `api.coingecko.com` |

All endpoints are **mainnet production**. No testnet support.

---

## Commands

### doctor

Checks the signers' address derivation on sBTC's own test key set, then reads the reserve, the prices, the fees and the chain tips, and says which did not answer. It also says what the reserve reads, in `hodlmm_signal` and in `message`: `status` is `ok` on `GREEN`, `warning` on `YELLOW`, `critical` on `RED`, and `degraded` when any check did not pass.

```bash
bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts doctor
```

### install-packs

No additional packs required: fully self-contained.

```bash
bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts install-packs
```

### run

Fetch live data, compute reserve ratio and peg score, output JSON.

```bash
bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts run
bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts run --threshold 90
```
