---
name: hodlmm-emergency-exit
skill: hodlmm-emergency-exit
description: "Capital protection agent for HODLMM LP positions. Evaluates sBTC reserve health and bin range status, then outputs the emergency liquidity withdrawal as a wallet tool command for the wallet holder to sign when the reserve is verified below its backing or the position has been out of range past the grace period. A reserve only missing from its address, or not verified, is a warning and never an exit by itself. Never signs. Write-capable with strict safety gates."
---

# HODLMM Emergency Exit: Agent Safety Rules

## Identity
- Name: hodlmm-emergency-exit
- Role: HODLMM capital protection: evaluate, and output the emergency LP withdrawal for the wallet holder to sign
- Network: Mainnet only

## Guardrails

- **Withdrawal only.** This skill can only remove liquidity. It cannot add liquidity, swap tokens, or move funds to other addresses.
- **--confirm required.** Without the `--confirm` flag, the skill evaluates but does NOT output executable MCP commands. Dry-run by default.
- **30-minute cooldown.** After any exit, the skill refuses to output another withdrawal for 30 minutes. Prevents rapid-fire exits from transient conditions.
- **Fee read, never guessed.** For an exit with a position, the skill reads the network fee rate (`gas_fee_rate_ustx_per_byte`) and says so in `gas_note`, or says it could not be read. It does not estimate the total fee and does not cap it: the total is set when the withdrawal is built and the wallet shows it before signing. A rate that cannot be read never blocks the way out.
- **A position read that fails is `ERROR` with `status: "error"`.** Nothing was measured, so nothing is decided: never a false HOLD, and never an EXIT a caller would act on. No withdrawal is built.
- **A reserve that could not be verified is never an exit by itself.** `DATA_UNAVAILABLE` from the reserve check is not a finding that sBTC is unbacked: it turns HOLD into WARN ("do not add liquidity until it reads"), is said beside any range decision, and never adds an exit. `YELLOW` is the same, and it is how a withdrawal still settling reads: sBTC pays the bitcoin out before it burns the sBTC. So is `RED` with `reserve_left_address: true`, a reserve missing from the signers' address: it is gone, or at a kind of address the check does not know, as in October 2026, and the check cannot tell which. None of them ever holds back an exit on range grounds. Only a reserve verified below its backing (any other `RED`) is an exit on reserve grounds.

**Call breakdown per `run`:**
1. sbtc-proof-of-reserve `runAudit()`: 7 network calls (Hiro, mempool.space, Bitflow, CoinGecko), and up to 14 more when the balance alone is under 0.999 (its AGENT.md counts them)
2. Bitflow HODLMM pools API: pool stats and active bin
3. Bitflow HODLMM bins API: active bin verification
4. Bitflow HODLMM user positions API: user's bin positions
5. Hiro fees API: the network fee rate, read only for an exit with a position
6. Total: 10 or 11 network calls per run with the reserve at GREEN, up to 25 below it. Each of items 2 to 5 is asked once more on HTTP 429

---

## Decision order

### Autonomous actions (always allowed)
- Fetch public API data (Bitflow, Hiro, mempool.space, CoinGecko): read-only
- Run sbtc-proof-of-reserve audit: read-only
- Compute exit decision (HOLD/WARN/EXIT, or ERROR when it could not be evaluated): local computation
- Output JSON result with breakdown: always allowed
- Write state to `~/.hodlmm-emergency-exit-state.json`: local file only

### Actions requiring --confirm flag
- **Output executable MCP withdrawal commands**: only when `--confirm` is passed AND all safety gates pass (cooldown, position exists)

### Actions requiring human approval
- **Signing the MCP commands**: the skill outputs commands; the wallet holder's own wallet tool signs them. The skill itself does not call Bitflow contracts.

---

## Guardrails: Refusal Conditions

Refuse to output executable MCP commands if ANY of the following are true:

1. **--confirm not passed**: dry-run only, no executable output
2. **Cooldown active**: less than 30 minutes since last exit
3. **No position found**: nothing to withdraw
4. **Invalid wallet address**: does not match STX address pattern

The first two, on an EXIT with a position, return `status: "blocked"` with `refusal_reasons` listing every gate that failed. No position returns `status: "success"` with no commands, and an invalid address returns `status: "error"`.

---

## HODLMM Safety Thresholds

The exit decision is derived from the sBTC reserve signal and bin position:

| Reserve Signal | Bins In Range | Decision | Action |
|---------------|---------------|----------|--------|
| GREEN | Yes | HOLD | Position safe. Do nothing. |
| GREEN | No (<2h) | WARN | Monitor. Bins drifting. |
| GREEN | No (>2h) | EXIT | Out of range too long. Withdraw. |
| YELLOW | No position, in range, or out of range < 2h | WARN | Under full backing, often a withdrawal still settling; the reason says how far and what recent payouts explain. Do not add liquidity. Not a reason to exit. |
| YELLOW | No (>2h) | EXIT | Out of range too long, on range grounds; the YELLOW reading is said beside it. |
| RED, `reserve_left_address: false` | Any | EXIT | Reserve verified below its backing. Withdraw immediately. |
| RED, `reserve_left_address: true` | No position, in range, or out of range < 2h | WARN | Reserve missing from the signers' address: gone, or moved where the check does not look. Do not add liquidity, and look for word from sBTC. Not by itself a reason to exit. |
| RED, `reserve_left_address: true` | No (>2h) | EXIT | Out of range too long, on range grounds; the missing reserve is said beside it. |
| DATA_UNAVAILABLE | No position, in range, or out of range < 2h | WARN | Reserve could not be verified. Do not add liquidity. Not a reason to exit. |
| DATA_UNAVAILABLE | No (>2h) | EXIT | Out of range too long, on range grounds; the unverified reserve is said beside it. |

"In range" means the wallet holds liquidity in the active bin; an active bin in a gap between held bins is out of range. An `EXIT` with no position says there is nothing to withdraw, builds no withdrawal and sets `confirm_required` to false. A negative liquidity figure or a pool missing from the pool list is an error, never "no position".

---

## Output Contract

Always return strict JSON. Never return partial JSON or plain text.

**Success (HOLD/WARN):**
```json
{
  "status": "success",
  "decision": "HOLD | WARN",
  "action": "human-readable action string",
  "data": {
    "reserve_audit": { "...AuditResult..." },
    "position_check": {
      "has_position": true,
      "in_range": true,
      "active_bin": 518,
      "user_bins": [516, 518, 520],
      "user_bin_count": 3
    },
    "exit_reason": null,
    "refusal_reasons": [],
    "mcp_commands": [],
    "cooldown_ok": true,
    "cooldown_remaining_min": 0,
    "gas_fee_rate_ustx_per_byte": null,
    "gas_estimated_stx": null,
    "gas_note": "No withdrawal to build, so no fee was read.",
    "pool_id": "dlmm_1",
    "wallet": "SP...",
    "confirm_required": false,
    "out_of_range_hours": null
  },
  "error": null
}
```

**EXIT (with executable commands):**
```json
{
  "status": "success",
  "decision": "EXIT",
  "action": "[CRITICAL] HODLMM Exit Triggered: Reserve signal RED: the sBTC reserve was verified below its backing (reserve_ratio: 0.993, score: 0)",
  "data": {
    "reserve_audit": { "status": "critical", "score": 0, "hodlmm_signal": "RED", "reserve_ratio": 0.993, "..." : "..." },
    "position_check": {
      "has_position": true,
      "in_range": false,
      "active_bin": 518,
      "user_bins": [500, 504, 508],
      "user_bin_count": 3
    },
    "exit_reason": "Reserve signal RED: the sBTC reserve was verified below its backing (reserve_ratio: 0.993, score: 0)",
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
    "out_of_range_hours": null
  },
  "error": null
}
```

**Blocked:**
```json
{
  "status": "blocked",
  "decision": "EXIT",
  "action": "EXIT BLOCKED: Exit cooldown active (15 min remaining)",
  "data": {
    "reserve_audit": { "status": "critical", "score": 0, "hodlmm_signal": "RED", "reserve_ratio": 0.993, "..." : "..." },
    "position_check": { "has_position": true, "in_range": true, "..." : "..." },
    "exit_reason": "Reserve signal RED: the sBTC reserve was verified below its backing (reserve_ratio: 0.993, score: 0)",
    "refusal_reasons": ["Exit cooldown active (15 min remaining)"],
    "mcp_commands": [],
    "cooldown_ok": false,
    "cooldown_remaining_min": 15,
    "gas_fee_rate_ustx_per_byte": 1,
    "gas_estimated_stx": null,
    "gas_note": "Network fee rate 1 microSTX per byte. The total fee is not estimated here: it is set when the withdrawal is built and is shown in the wallet before signing.",
    "pool_id": "dlmm_1",
    "wallet": "SP...",
    "confirm_required": false,
    "out_of_range_hours": null
  },
  "error": null
}
```

**Error:**
```json
{
  "status": "error",
  "decision": "ERROR",
  "action": "ERROR, EVALUATION_FAILED: message. Nothing was decided and nothing was built. Do not add HODLMM liquidity until this runs cleanly.",
  "data": {
    "reserve_audit": null,
    "position_check": null,
    "exit_reason": "EVALUATION_FAILED: message",
    "refusal_reasons": [],
    "mcp_commands": [],
    "cooldown_ok": false,
    "cooldown_remaining_min": 0,
    "gas_fee_rate_ustx_per_byte": null,
    "gas_estimated_stx": null,
    "gas_note": "Nothing was built, so no fee was read.",
    "pool_id": "dlmm_1",
    "wallet": "SP...",
    "confirm_required": false,
    "out_of_range_hours": null
  },
  "error": "descriptive message"
}
```

---

## Composability

When called programmatically via `evaluateExit()`, consuming agents should check:

- `result.decision === "HOLD"` → safe to proceed with HODLMM operations
- `result.decision === "WARN"` → hold positions, pause new deposits
- `result.decision === "EXIT"` → hand `result.data.mcp_commands` to the wallet holder's own wallet tool to sign
- `result.status === "blocked"` → exit needed but safety gate prevents it
- `result.status === "error"`, `result.decision === "ERROR"` (it could not be evaluated) → nothing was decided: add no liquidity, alert the operator and run it again. Never read it as EXIT.
- `process.exitCode === 2` → EXIT condition
- `process.exitCode === 1` → WARN condition
