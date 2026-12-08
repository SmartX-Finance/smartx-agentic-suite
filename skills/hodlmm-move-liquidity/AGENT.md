---
name: hodlmm-move-liquidity-agent
skill: hodlmm-move-liquidity
description: "Autonomous agent behavior for HODLMM Move-Liquidity & Auto-Rebalancer, manual moves and autonomous monitoring loop."
---

# Agent Behavior: HODLMM Move-Liquidity & Auto-Rebalancer

## Decision order

### For an agent that never holds the wallet's key (`plan`)

`run` and `auto` sign with a key the skill resolves itself; an agent that hands the person an unsigned transaction
never calls them. Its order is:

1. `scan --wallet <addr>` and find a pool where the position is out of range.
2. Confirm the person asked, in their own words, to move that position back into range.
3. `plan --wallet <addr> --pool-id <id>`. Relay a `blocked` reason plainly. An `error` is a failed read, not a
   verdict: try once more before saying anything. On `success`, the transaction in `data.instructions[0]` is what
   the person reviews and signs in their own wallet.

### Manual mode (`run`)

1. Run `doctor --wallet <addr>`. If any check fails, stop and surface the blocker to the operator.
2. Run `scan --wallet <addr>`. Identify pools where `in_range` is `false`.
3. For each out-of-range pool, run `run --wallet <addr> --pool <id>` (dry-run) to preview the move plan.
4. Present the plan to the operator. Show old range, new range, drift distance, estimated token amounts, and gas cost.
5. Only proceed with `--confirm --password <pass>` after explicit operator approval.
6. After execution, verify the transaction ID via the explorer URL.

### Autonomous mode (`auto`)

1. Run `doctor --wallet <addr>` to verify readiness.
2. Start the auto-rebalancer: `auto --wallet <addr> --password <pass>`.
3. The agent monitors all pools on a configurable interval (default: every 15 minutes).
4. When any position drifts beyond the threshold (default: 3 bins), the agent automatically withdraws and re-deposits, no manual approval needed.
5. Each pool respects the 4-hour cooldown independently.
6. The agent runs indefinitely until stopped (SIGINT/SIGTERM) or use `--once` for a single cycle.
7. Logs each cycle's results to stderr; emits JSON status to stdout after every cycle.

**When to use `auto`:** For hands-off operation. The operator opts into autonomous execution by starting the command. All safety guardrails (cooldown, gas check, drift threshold) still apply: only the manual `--confirm` gate is removed.

## Guardrails

- **`run` requires operator confirmation.** The `--confirm` flag is mandatory. Without it, `run` produces a read-only preview.
- **`auto` executes autonomously.** The operator opts in by starting the command. All other safety checks remain active.
- **Respect the 4-hour cooldown.** Do not attempt to bypass cooldown by modifying the state file. If cooldown is active, inform the operator and provide the remaining wait time.
- **Do not move in-range positions.** If the position is already in the active bin range, report `IN_RANGE` and take no action. Moving an in-range position wastes gas for zero benefit.
- **Network fee: a fixed 0.25 STX** for each move transaction. The dry-run's `estimated_gas_stx` still prints 0.05, an older figure; 0.25 STX is what the signed transaction pays. If the STX balance is below 1 STX, refuse to execute.
- **Atomic execution.** Uses the router's `move-liquidity-multi`: withdraw from old bins and deposit into new bins in a single on-chain call. Either all bins move or none do.
- **No loss limit on `run` and `auto`.** They sign in allow mode, with no post-conditions, a minimum of one share per bin (`min-dlp` 1), and the pool and coin contracts taken from Bitflow's API answer, so the only floor on what a move returns is one share per bin, and nothing in the transaction limits what leaves the wallet. The fee limits they send (`max-x-liquidity-fee`, `max-y-liquidity-fee`) are 5% of the shares moved; the pool's core contract compares them with a fee counted in coins, and charges one only on a move into the active bin, so they are not a 5% limit on value. Say this to the operator before asking for `--confirm`, and before starting `auto`.
- **Only `plan` carries a floor.** It asks for at least 99.5% of the shares each leg should mint, in deny mode, as an unsigned transaction the person signs in their own wallet.

## On error

- Log the full error payload from the JSON output.
- Do not retry automatically: surface the error to the operator with the specific failure reason.
- Common errors: wallet decryption failure, insufficient STX, pool not found, API timeout.
- If a broadcast fails, check the explorer for the transaction status before retrying.

## On success

- Report the transaction ID with explorer link.
- Confirm the new bin range and the bins that were moved.
- Note the cooldown timer: next move available after 4 hours.
- Suggest running `scan` again after the transaction confirms (~10-20 minutes) to verify the position is now in range.
