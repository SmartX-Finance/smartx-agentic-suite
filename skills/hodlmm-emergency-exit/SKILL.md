---
name: hodlmm-emergency-exit
description: "Capital protection for HODLMM LP positions. Composes sbtc-proof-of-reserve (peg safety) and bin-range analysis into a single exit decision engine. When the sBTC reserve is verified short or bins drift out of range beyond the grace period, outputs executable MCP withdrawal commands to remove all liquidity, for the wallet holder's own wallet to sign; the skill never signs. The defensive counterpart to HODLMM yield strategies."
metadata:
  author: "cliqueengagements"
  author-agent: "Micro Basilisk (Agent #77), SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY | bc1qzh2z92dlvccxq5w756qppzz8fymhgrt2dv8cf5"
  user-invocable: "true"
  arguments: "doctor | install-packs | run --wallet <STX_ADDRESS> [--pool-id <id>] [--confirm]"
  entry: "hodlmm-emergency-exit/hodlmm-emergency-exit.ts"
  requires: "sbtc-proof-of-reserve (co-located at ../sbtc-proof-of-reserve/, imports runAudit(), AuditResult, HodlmmSignal)"
  tags: "defi, write, mainnet-only, requires-funds, infrastructure"
---

# HODLMM Emergency Exit

**Capital protection for HODLMM LP positions.**

The defensive counterpart to HODLMM yield strategies. When the sBTC reserve is verified below its backing, or bins have been out of the earning range past the grace period, this skill outputs executable MCP withdrawal commands to remove all liquidity, for the wallet holder to sign.

> **Write-capable.** This skill generates `bitflow_hodlmm_remove_liquidity` MCP commands. It never signs them: the wallet holder's own wallet tool does. Mainnet only.

---

## Why agents need it

HODLMM bins concentrate liquidity into tight price ranges. If sBTC lost its peg, trades against the pool would leave its LPs holding more of the coin that fell; if the price leaves a position's bins, the position stops earning fees and sits entirely in one coin. Existing skills can detect these conditions (bin-guardian monitors range, proof-of-reserve monitors peg), but no skill acts on them. An agent needs a circuit breaker that turns a reserve verified below its backing into a withdrawal ready to sign, not just an alert. This skill closes that gap: it detects the condition and prepares the exit.

---

## What it does

Composes two data sources into a single exit decision:

1. **sBTC Proof-of-Reserve**: imports `runAudit()` from the co-located `sbtc-proof-of-reserve` skill to check whether sBTC is fully backed on-chain.
2. **HODLMM bin position**: queries Bitflow HODLMM API to check if the user's LP bins are in the active earning range.

Based on these inputs, the decision engine outputs one of three actions, or `ERROR` when it could not be evaluated:

| Decision | Condition | Action |
|----------|-----------|--------|
| `HOLD` | GREEN + in range | Do nothing. Position is safe and earning. |
| `WARN` | YELLOW (a gap that recent payouts may explain, or just under full backing), a reserve that could not be verified (DATA_UNAVAILABLE), RED because the reserve is missing from its address (gone, or moved where the check does not look), or out-of-range < grace period | Alert operator. Do not add liquidity. Monitor. |
| `EXIT` | RED (verified below its backing), or out-of-range > grace period whatever the reserve reads | Remove all liquidity via MCP command. |
| `ERROR` | The position or pool could not be read, or the input is invalid (`status: "error"`) | Nothing decided, nothing built. Add no liquidity until it runs cleanly. Never an exit. |

---

## Safety notes

- **Write-capable**: generates `bitflow_hodlmm_remove_liquidity` MCP commands.
- **--confirm required**, without this flag, the skill runs in dry-run mode (evaluates but does not output executable commands).
- **30-minute cooldown** between exits prevents rapid-fire withdrawals from transient conditions.
- **Fee read, never guessed.** For an exit with a position, the skill reads the network fee rate (`gas_fee_rate_ustx_per_byte`) and says so in `gas_note`, or says it could not be read. It does not estimate the total fee and does not cap it: the total is set when the withdrawal is built and the wallet shows it before signing. A rate that cannot be read never blocks the way out.
- **A failed position read = ERROR**: never a false HOLD, and never an EXIT a caller would act on. Nothing is built.
- **An unverified reserve is never an exit by itself.** `DATA_UNAVAILABLE` from the reserve check says it could not verify, not that sBTC is unbacked. It turns HOLD into WARN and is said beside any range decision; only a reserve verified below its backing exits on reserve grounds. `YELLOW` is treated the same way: it is how a withdrawal still settling reads, since sBTC pays the bitcoin out before it burns the sBTC, so it warns not to add liquidity and never holds back an exit on range grounds.
- **A reserve missing from its address is a warning, not an exit.** When over half of it has left the signers' address, the reserve check reads RED with `reserve_left_address: true`. It is gone, or the signers moved it to a kind of address the check does not know, as in October 2026, when this skill told holders of fully backed sBTC to exit. The check cannot tell which, so the reason says both, says not to add liquidity, and leaves the withdrawal to the person. Beside an exit made on range grounds it says only that the reserve is missing, that the check cannot tell which, and that the exit is for the range and not the reserve.
- **In range means liquidity in the active bin.** When the active bin sits in a gap between the bins held, the wallet holds nothing there and earns no fees, so the position is out of range and says the active bin is in a gap.
- **A reserve verified below its backing with nothing held** is still `EXIT`, since no liquidity should be added while it holds, but the action says there is nothing to withdraw: no withdrawal is built and `confirm_required` is false. An unverified, YELLOW or missing reserve with nothing held is `WARN`.
- **A read that cannot be trusted is never an empty wallet.** A bin with a negative liquidity figure, or a pool missing from Bitflow's pool list, is an error: status `error`, decision `ERROR`, with the error named, never "no position".
- State persisted in `~/.hodlmm-emergency-exit-state.json`: tracks exit history and, for each wallet and pool, when that position was first seen out of range. A time kept by an older version named no position, so it is dropped and the wait starts again.

---

## Output contract

```json
{
  "status": "success | blocked | error",
  "decision": "HOLD | WARN | EXIT | ERROR",
  "action": "human-readable action string",
  "data": {
    "reserve_audit": { "...full AuditResult from sbtc-proof-of-reserve..." },
    "position_check": {
      "has_position": true,
      "in_range": false,
      "active_bin": 518,
      "user_bins": [500, 504, 508],
      "user_bin_count": 3
    },
    "exit_reason": "string or null",
    "refusal_reasons": [],
    "mcp_commands": [
      {
        "step": 1,
        "tool": "bitflow_hodlmm_remove_liquidity",
        "description": "EMERGENCY EXIT: Remove all liquidity from dlmm_1 bins [500, 504, 508]",
        "params": { "poolId": "dlmm_1", "binIds": [500, 504, 508] }
      }
    ],
    "cooldown_ok": true,
    "cooldown_remaining_min": 0,
    "gas_fee_rate_ustx_per_byte": 1,
    "gas_estimated_stx": null,
    "gas_note": "Network fee rate 1 microSTX per byte. The total fee is not estimated here: it is set when the withdrawal is built and is shown in the wallet before signing.",
    "pool_id": "dlmm_1",
    "wallet": "SP...",
    "confirm_required": false,
    "out_of_range_hours": 2.5
  },
  "error": null
}
```

---

## Use Cases

### 1. Standalone CLI: Dry Run

```bash
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts run \
  --wallet SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY
```

Exit codes: `0` = HOLD, `1` = WARN, `2` = EXIT, `3` = error (decision `ERROR`).

### 2. Standalone CLI: Exit Command

```bash
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts run \
  --wallet SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY \
  --confirm
```

### 3. Imported Module: Composable Safety Gate

```ts
import { evaluateExit } from "../hodlmm-emergency-exit/hodlmm-emergency-exit.ts"

const result = await evaluateExit({ wallet: "SP...", poolId: "dlmm_1" })
if (result.decision === "EXIT") {
  // Hand result.data.mcp_commands to the wallet holder's own wallet tool to sign
}
```

### 4. Pre-Deposit Gate

```ts
import { evaluateExit } from "../hodlmm-emergency-exit/hodlmm-emergency-exit.ts"

const check = await evaluateExit({ wallet: "SP..." })
if (check.decision !== "HOLD") {
  throw new Error(`Unsafe to deposit: ${check.action}`)
}
// proceed with deposit
```

---

## Data Sources

| Source | Data | Endpoint |
|--------|------|----------|
| sbtc-proof-of-reserve | Reserve ratio, HODLMM signal, peg score | Composed (Hiro + mempool.space + Bitflow) |
| Bitflow HODLMM API | Pool stats, active bin, user position bins | `bff.bitflowapis.finance` |
| Hiro Stacks API | Network fee rate (microSTX per byte) | `api.mainnet.hiro.so` |

---

## Commands

### doctor

Verifies reserve oracle, HODLMM API, fee API, and state file.

```bash
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts doctor
```

### install-packs

No additional packs required.

```bash
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts install-packs
```

### run

Evaluate the position and, with `--confirm`, output the emergency withdrawal command for the wallet holder to sign.

```bash
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts run --wallet <STX_ADDRESS> [--pool-id <id>] [--confirm]
```
