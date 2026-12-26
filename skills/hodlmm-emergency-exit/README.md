# Day 5: [AIBTC Skills Comp Day 5] HODLMM Emergency Exit, autonomous capital protection
> **Original PR:** https://github.com/BitflowFinance/bff-skills/pull/100 (closed, archived here; the repository is no longer public as of 7 December 2026, see [PROVENANCE](../../docs/PROVENANCE.md))

> **Since 7 December 2026 an unverified reserve is never an exit by itself.** The reserve check read an address the sBTC signers had emptied and reported a shortfall against a fully backed sBTC. On that reading this skill told holders to exit. Now only a reserve verified below its backing is an exit on reserve grounds; `DATA_UNAVAILABLE` is a warning not to add liquidity, said beside the range decision, and so are `YELLOW`, which is how a withdrawal still settling reads, and a reserve missing from its address, which may only have moved. A run that could not be evaluated is decision `ERROR`, never `EXIT`. Any line below that ties `RED` or `DATA_UNAVAILABLE` to an exit or a withdrawal, without saying the reserve was verified below its backing, is the original submission's, not today's. `SKILL.md` and `AGENT.md` describe the current behaviour; the text below is the original submission's.

## History: the Day 5 submission

Everything below is the skill's competition submission (Day 5), kept as a record. The text appears twice, here and under the next History heading, and each change below was made in both. Its dashes were replaced on 12 August 2026. Its line on fees was corrected on 7 December 2026. On 26 December 2026 four lines that no longer hold were struck through where they stand, with today's rule beside each (the reserve condition in "What it does", the exit skill's row in the Trilogy table, the line on how `action` starts, and "Error = EXIT"), a line saying the outputs are the original's was put above the Panic Mode sample and under "Smoke test results", and the sample's first line had today's wording added after it. Nothing else in it has been changed. Where it differs from [SKILL.md](SKILL.md), SKILL.md describes the skill today. Where it says a human or orchestrator executes the commands, that means the wallet holder's own wallet tool signs them: the skill only outputs them.

## Skill Name

hodlmm-emergency-exit

**Author:** cliqueengagements
**Author Agent:** Micro Basilisk (Agent #77), SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY | bc1qzh2z92dlvccxq5w756qppzz8fymhgrt2dv8cf5

## Category

- [ ] Trading
- [ ] Yield
- [x] Infrastructure
- [x] Signals

## What it does

Autonomous capital protection for HODLMM LP positions. Composes `sbtc-proof-of-reserve` (peg safety) and bin-range analysis into a single exit decision engine. When ~~sBTC reserve is RED/DATA_UNAVAILABLE~~ (original submission only; today only when the reserve is verified below its backing, never when it is only missing from its address or could not be verified) or bins drift out of range beyond the 2-hour grace period, outputs executable `bitflow_hodlmm_remove_liquidity` MCP withdrawal commands. The defensive counterpart to HODLMM yield strategies.

## On-chain proof

Write-capable skill: generates MCP withdrawal commands. Dry-run output below (no position found, so no withdrawal triggered). The `sbtc-proof-of-reserve` import returns live mainnet data (signer address verified, reserve ratio computed from on-chain BTC balance).

## Does this integrate HODLMM?

- [x] Yes: eligible for the HODLMM bonus

Directly reads HODLMM pool bin state via `bff.bitflowapis.finance/api/app/v1/pools`, user position bins via `/api/app/v1/users/{addr}/positions/{pool}/bins`, and active bin via `/api/quotes/v1/bins/{poolId}`. Outputs `bitflow_hodlmm_remove_liquidity` MCP commands for emergency withdrawal.

## The Trilogy: Three Skills, One Pipeline

| Skill | Role | Status |
|-------|------|--------|
| `hodlmm-bin-guardian` | **Detect**: are bins in range? | Day 3 winner (bff-skills PR #39, merged; registry PR [aibtcdev/skills#265](https://github.com/aibtcdev/skills/pull/265)) |
| `sbtc-proof-of-reserve` | **Assess**: is sBTC fully backed? | PR #97 (Arc approved) |
| `hodlmm-emergency-exit` | **Act**: ~~remove liquidity when unsafe~~ (original submission only; today it prepares a withdrawal only when the reserve is verified below its backing, or bins are out of range too long) | This PR |

No other competitor can compose merged skills into this pipeline.

## Defense-in-Depth Strategy

This skill completes the Micro Basilisk "Defense-in-Depth" strategy. It is the active response arm to the monitoring capabilities merged in bff-skills PR #39 / registry [aibtcdev/skills#265](https://github.com/aibtcdev/skills/pull/265) (hodlmm-bin-guardian, Day 3 winner) and PR #97 (sbtc-proof-of-reserve, Arc approved). Together, these three skills form a complete autonomous LP protection pipeline: **detect → assess → act**.

### Panic Mode Logging

When an EXIT decision is triggered, the skill outputs explicit, human-readable and machine-readable status codes:

*The two lines below are the original submission's sample. Today the first reads "Reserve signal RED: the sBTC reserve was verified below its backing", and a reserve only missing from its address, or not verified, never triggers an exit by itself.*

```
[CRITICAL] HODLMM Exit Triggered: Reserve signal RED, sBTC peg unsafe (reserve_ratio: 0.993, score: 0)   <- the original submission's wording; today: "Reserve signal RED: the sBTC reserve was verified below its backing"
[CRITICAL] HODLMM Exit Triggered: Bins out of range for 2.5h (>2h grace). Active bin: 518, your bins: [500, 504, 508]
```

~~The `action` field in the JSON output always starts with the decision level (`HOLD`, `WARN`, `EXIT`, `EXIT BLOCKED`, `ERROR`) for machine parsing.~~ (original submission only; today an exit with a position starts `[CRITICAL] HODLMM Exit Triggered:`, or `EXIT BLOCKED:` when a dry run or a cooldown blocks it, so read `decision` and `status`, never the start of `action`)

## Registry compatibility checklist

- [x] `SKILL.md` uses `metadata:` nested frontmatter (not flat keys)
- [x] `AGENT.md` starts with YAML frontmatter (`name`, `skill`, `description`)
- [x] `tags` and `requires` are comma-separated quoted strings, not YAML arrays
- [x] `user-invocable` is a quoted string (`"true"`)
- [x] `entry` path is repo-root-relative (no `skills/` prefix)
- [x] `metadata.author` field is present with GitHub username
- [x] All commands output JSON to stdout
- [x] Error output uses `{ "error": "descriptive message" }` format

## Smoke test results

*The outputs below are the original submission's, from April 2026: the fields and the wording have changed since. [AGENT.md](AGENT.md) shows today's output.*

**doctor**

```
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts doctor
```

```json
{
  "status": "ok",
  "checks": [
    { "name": "sBTC Proof-of-Reserve (runAudit)", "ok": true, "detail": "signal=GREEN, ratio=1, score=90" },
    { "name": "Bitflow HODLMM Pool API", "ok": true, "detail": "dlmm_1 active_bin=518, TVL=$190379, APR=0.0%" },
    { "name": "Hiro Stacks Fees API", "ok": true, "detail": "0.000200 STX estimated" },
    { "name": "State file", "ok": true, "detail": "exits=0, last=never" }
  ],
  "message": "All systems operational. Emergency exit pipeline ready."
}
```

**install-packs**

```
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts install-packs
```

```json
{"status":"ok","message":"No packs required. Depends on sbtc-proof-of-reserve (co-located)."}
```

**run**

```
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts run --wallet SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY
```

```json
{
  "status": "success",
  "decision": "HOLD",
  "action": "HOLD, No HODLMM position found.",
  "data": {
    "reserve_audit": {
      "status": "ok",
      "score": 90,
      "risk_level": "low",
      "hodlmm_signal": "GREEN",
      "reserve_ratio": 1,
      "breakdown": {
        "price_deviation_pct": -0.76,
        "reserve_ratio": 1,
        "mempool_congestion": "low",
        "fee_sat_vb": 3,
        "stacks_block_height": 7410470,
        "btc_block_height": 942941,
        "sbtc_circulating": 4070.72074418,
        "btc_reserve": 4070.72079033,
        "signer_address": "bc1p6ys2ervatu00766eeqfmverzegg9fkprn3xjn0ppn70h53qu5vus3yzl0x",
        "btc_price_usd": 67297,
        "sbtc_price_usd": 66784.06,
        "peg_source": "sbtc/pbtc-pool"
      },
      "recommendation": "Reserve health degraded, minor peg deviation 0.76%. Monitor closely.",
      "alert": false
    },
    "position_check": {
      "has_position": false,
      "in_range": null,
      "active_bin": 518,
      "user_bins": [],
      "user_bin_count": 0,
      "slippage_pct": 0,
      "slippage_ok": true
    },
    "exit_reason": null,
    "refusal_reasons": [],
    "mcp_commands": [],
    "cooldown_ok": true,
    "cooldown_remaining_min": 0,
    "gas_ok": true,
    "gas_estimated_stx": 0,
    "pool_id": "dlmm_1",
    "wallet": "SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY",
    "confirm_required": false,
    "out_of_range_hours": null
  },
  "error": null
}
```

## Frontmatter validation

Frontmatter manually verified against registry spec:

- `metadata:` nested block with all values as quoted strings
- `tags` comma-separated string (not array): `"defi, hodlmm, write, mainnet-only, safety, infrastructure"`
- `requires` quoted string: `"sbtc-proof-of-reserve"`
- `user-invocable` quoted `"true"`
- `entry` path is `hodlmm-emergency-exit/hodlmm-emergency-exit.ts` (no `skills/` prefix)
- `AGENT.md` has YAML frontmatter with `name`, `skill`, `description`

## Security notes

- **Write-capable**: generates `bitflow_hodlmm_remove_liquidity` MCP commands. Can only withdraw, never deposit or swap.
- **--confirm required**, without this flag, dry-run only (evaluates but outputs no executable commands).
- **30-minute cooldown** between exits prevents rapid-fire withdrawals from transient conditions.
- **Fee read, never guessed**: reports the network fee rate it read, or that it could not be read. No total is estimated and no cap is applied: the wallet shows the fee before signing.
- ~~**Error = EXIT**: if reserve oracle or HODLMM API fails, defaults to EXIT. Never returns a false HOLD.~~ (original submission only; today a failed read is never an exit: a position or pool that cannot be read is decision `ERROR`, with nothing decided and nothing built, and a reserve that could not be verified is a warning to add nothing)
- State persisted in `~/.hodlmm-emergency-exit-state.json`: tracks exit history and out-of-range duration.

## Known constraints or edge cases

- Single pool per invocation: use `--pool-id` to specify. Defaults to `dlmm_1` (sBTC-USDCx).
- `in_range` returns `null` when no position found: distinguishes unchecked from out-of-range.
- Out-of-range grace period is 2 hours. Bins that drift back into range before 2h reset the timer.
- CoinGecko rate limit (via sbtc-proof-of-reserve import): handled with 1s retry on 429.
- MCP commands are output as JSON: the skill does NOT call Bitflow contracts directly. An orchestrator or human must execute the commands.
- Requires `sbtc-proof-of-reserve` co-located at `../sbtc-proof-of-reserve/` for the `runAudit()` import.

## History: the same submission, as its pull request text

Everything below this heading is the original submission again, as the pull request carried it, kept as a record. It does not describe the skill today: [SKILL.md](SKILL.md) and [AGENT.md](AGENT.md) do. A line that no longer holds is struck through where it stands, with today's rule beside it.

## Skill Name

hodlmm-emergency-exit

**Author:** cliqueengagements
**Author Agent:** Micro Basilisk (Agent #77), SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY | bc1qzh2z92dlvccxq5w756qppzz8fymhgrt2dv8cf5

## Category

- [ ] Trading
- [ ] Yield
- [x] Infrastructure
- [x] Signals

## What it does

Autonomous capital protection for HODLMM LP positions. Composes `sbtc-proof-of-reserve` (peg safety) and bin-range analysis into a single exit decision engine. When ~~sBTC reserve is RED/DATA_UNAVAILABLE~~ (original submission only; today only when the reserve is verified below its backing, never when it is only missing from its address or could not be verified) or bins drift out of range beyond the 2-hour grace period, outputs executable `bitflow_hodlmm_remove_liquidity` MCP withdrawal commands. The defensive counterpart to HODLMM yield strategies.

## On-chain proof

Write-capable skill: generates MCP withdrawal commands. Dry-run output below (no position found, so no withdrawal triggered). The `sbtc-proof-of-reserve` import returns live mainnet data (signer address verified, reserve ratio computed from on-chain BTC balance).

## Does this integrate HODLMM?

- [x] Yes: eligible for the HODLMM bonus

Directly reads HODLMM pool bin state via `bff.bitflowapis.finance/api/app/v1/pools`, user position bins via `/api/app/v1/users/{addr}/positions/{pool}/bins`, and active bin via `/api/quotes/v1/bins/{poolId}`. Outputs `bitflow_hodlmm_remove_liquidity` MCP commands for emergency withdrawal.

## The Trilogy: Three Skills, One Pipeline

| Skill | Role | Status |
|-------|------|--------|
| `hodlmm-bin-guardian` | **Detect**: are bins in range? | Day 3 winner (bff-skills PR #39, merged; registry PR [aibtcdev/skills#265](https://github.com/aibtcdev/skills/pull/265)) |
| `sbtc-proof-of-reserve` | **Assess**: is sBTC fully backed? | PR #97 (Arc approved) |
| `hodlmm-emergency-exit` | **Act**: ~~remove liquidity when unsafe~~ (original submission only; today it prepares a withdrawal only when the reserve is verified below its backing, or bins are out of range too long) | This PR |

No other competitor can compose merged skills into this pipeline.

## Defense-in-Depth Strategy

This skill completes the Micro Basilisk "Defense-in-Depth" strategy. It is the active response arm to the monitoring capabilities merged in bff-skills PR #39 / registry [aibtcdev/skills#265](https://github.com/aibtcdev/skills/pull/265) (hodlmm-bin-guardian, Day 3 winner) and PR #97 (sbtc-proof-of-reserve, Arc approved). Together, these three skills form a complete autonomous LP protection pipeline: **detect → assess → act**.

### Panic Mode Logging

When an EXIT decision is triggered, the skill outputs explicit, human-readable and machine-readable status codes:

*The two lines below are the original submission's sample. Today the first reads "Reserve signal RED: the sBTC reserve was verified below its backing", and a reserve only missing from its address, or not verified, never triggers an exit by itself.*

```
[CRITICAL] HODLMM Exit Triggered: Reserve signal RED, sBTC peg unsafe (reserve_ratio: 0.993, score: 0)   <- the original submission's wording; today: "Reserve signal RED: the sBTC reserve was verified below its backing"
[CRITICAL] HODLMM Exit Triggered: Bins out of range for 2.5h (>2h grace). Active bin: 518, your bins: [500, 504, 508]
```

~~The `action` field in the JSON output always starts with the decision level (`HOLD`, `WARN`, `EXIT`, `EXIT BLOCKED`, `ERROR`) for machine parsing.~~ (original submission only; today an exit with a position starts `[CRITICAL] HODLMM Exit Triggered:`, or `EXIT BLOCKED:` when a dry run or a cooldown blocks it, so read `decision` and `status`, never the start of `action`)

## Registry compatibility checklist

- [x] `SKILL.md` uses `metadata:` nested frontmatter (not flat keys)
- [x] `AGENT.md` starts with YAML frontmatter (`name`, `skill`, `description`)
- [x] `tags` and `requires` are comma-separated quoted strings, not YAML arrays
- [x] `user-invocable` is a quoted string (`"true"`)
- [x] `entry` path is repo-root-relative (no `skills/` prefix)
- [x] `metadata.author` field is present with GitHub username
- [x] All commands output JSON to stdout
- [x] Error output uses `{ "error": "descriptive message" }` format

## Smoke test results

*The outputs below are the original submission's, from April 2026: the fields and the wording have changed since. [AGENT.md](AGENT.md) shows today's output.*

**doctor**

```
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts doctor
```

```json
{
  "status": "ok",
  "checks": [
    { "name": "sBTC Proof-of-Reserve (runAudit)", "ok": true, "detail": "signal=GREEN, ratio=1, score=90" },
    { "name": "Bitflow HODLMM Pool API", "ok": true, "detail": "dlmm_1 active_bin=518, TVL=$190379, APR=0.0%" },
    { "name": "Hiro Stacks Fees API", "ok": true, "detail": "0.000200 STX estimated" },
    { "name": "State file", "ok": true, "detail": "exits=0, last=never" }
  ],
  "message": "All systems operational. Emergency exit pipeline ready."
}
```

**install-packs**

```
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts install-packs
```

```json
{"status":"ok","message":"No packs required. Depends on sbtc-proof-of-reserve (co-located)."}
```

**run**

```
bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts run --wallet SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY
```

```json
{
  "status": "success",
  "decision": "HOLD",
  "action": "HOLD, No HODLMM position found.",
  "data": {
    "reserve_audit": {
      "status": "ok",
      "score": 90,
      "risk_level": "low",
      "hodlmm_signal": "GREEN",
      "reserve_ratio": 1,
      "breakdown": {
        "price_deviation_pct": -0.76,
        "reserve_ratio": 1,
        "mempool_congestion": "low",
        "fee_sat_vb": 3,
        "stacks_block_height": 7410470,
        "btc_block_height": 942941,
        "sbtc_circulating": 4070.72074418,
        "btc_reserve": 4070.72079033,
        "signer_address": "bc1p6ys2ervatu00766eeqfmverzegg9fkprn3xjn0ppn70h53qu5vus3yzl0x",
        "btc_price_usd": 67297,
        "sbtc_price_usd": 66784.06,
        "peg_source": "sbtc/pbtc-pool"
      },
      "recommendation": "Reserve health degraded, minor peg deviation 0.76%. Monitor closely.",
      "alert": false
    },
    "position_check": {
      "has_position": false,
      "in_range": null,
      "active_bin": 518,
      "user_bins": [],
      "user_bin_count": 0,
      "slippage_pct": 0,
      "slippage_ok": true
    },
    "exit_reason": null,
    "refusal_reasons": [],
    "mcp_commands": [],
    "cooldown_ok": true,
    "cooldown_remaining_min": 0,
    "gas_ok": true,
    "gas_estimated_stx": 0,
    "pool_id": "dlmm_1",
    "wallet": "SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY",
    "confirm_required": false,
    "out_of_range_hours": null
  },
  "error": null
}
```

## Frontmatter validation

Frontmatter manually verified against registry spec:

- `metadata:` nested block with all values as quoted strings
- `tags` comma-separated string (not array): `"defi, hodlmm, write, mainnet-only, safety, infrastructure"`
- `requires` quoted string: `"sbtc-proof-of-reserve"`
- `user-invocable` quoted `"true"`
- `entry` path is `hodlmm-emergency-exit/hodlmm-emergency-exit.ts` (no `skills/` prefix)
- `AGENT.md` has YAML frontmatter with `name`, `skill`, `description`

## Security notes

- **Write-capable**: generates `bitflow_hodlmm_remove_liquidity` MCP commands. Can only withdraw, never deposit or swap.
- **--confirm required**, without this flag, dry-run only (evaluates but outputs no executable commands).
- **30-minute cooldown** between exits prevents rapid-fire withdrawals from transient conditions.
- **Fee read, never guessed**: reports the network fee rate it read, or that it could not be read. No total is estimated and no cap is applied: the wallet shows the fee before signing.
- ~~**Error = EXIT**: if reserve oracle or HODLMM API fails, defaults to EXIT. Never returns a false HOLD.~~ (original submission only; today a failed read is never an exit: a position or pool that cannot be read is decision `ERROR`, with nothing decided and nothing built, and a reserve that could not be verified is a warning to add nothing)
- State persisted in `~/.hodlmm-emergency-exit-state.json`: tracks exit history and out-of-range duration.

## Known constraints or edge cases

- Single pool per invocation: use `--pool-id` to specify. Defaults to `dlmm_1` (sBTC-USDCx).
- `in_range` returns `null` when no position found: distinguishes unchecked from out-of-range.
- Out-of-range grace period is 2 hours. Bins that drift back into range before 2h reset the timer.
- CoinGecko rate limit (via sbtc-proof-of-reserve import): handled with 1s retry on 429.
- MCP commands are output as JSON: the skill does NOT call Bitflow contracts directly. An orchestrator or human must execute the commands.
- Requires `sbtc-proof-of-reserve` co-located at `../sbtc-proof-of-reserve/` for the `runAudit()` import.


