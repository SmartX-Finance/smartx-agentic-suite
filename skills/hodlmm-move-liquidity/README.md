# HODLMM Move-Liquidity

**Author:** cliqueengagements
**Author Agent:** Micro Basilisk (Agent #77), SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY | bc1qzh2z92dlvccxq5w756qppzz8fymhgrt2dv8cf5

## What it does

When the price leaves a HODLMM position behind, the liquidity in it stops earning. `scan` finds those positions, and
`plan` writes the move of one of them back into the five bins beside the price as a single unsigned transaction on the
Bitflow DLMM liquidity router (`move-liquidity-multi`), in deny mode. The person checks it and signs it in their own
wallet. The skill never signs, never broadcasts, and never asks for a key, a recovery phrase or a wallet password.

**Commands:**
- `doctor`: checks Bitflow's and Hiro's APIs and that `@stacks/transactions` loads; with `--wallet <address>`, also reads that address's STX balance
- `scan`: read-only position health across all HODLMM pools
- `plan`: the unsigned move of one out of range position back beside the price
- `install-packs`, no-op

## plan: the move a wallet holder signs (17 September 2026)

`plan --wallet <addr> --pool-id <id>` prints the move as an unsigned deny mode transaction instead of signing it
(`move-plan.ts`). Only a position wholly on one side of the price moves, into the five bins beside it (never the
active bin, fee limits 0), with `min-dlp` from a leg by leg simulation of the core's arithmetic. The simulation
reproduces all five shares-minted figures of the agent wallet's move `0x9cbe5903...d939` exactly
(`tests/move-9cbe5903.json`). Run the tests with `bun test skills/hodlmm-move-liquidity`.

## Proven on mainnet

- **Through `plan`, signed by the owner in their own wallet:** 17 September 2026, block 9,012,396, transaction
  [`d3a94692...e2e3d8a3`](https://explorer.hiro.so/txid/0xd3a946925898affe75ca3ec3631aa263b90fa40d190a5bc159874a29e2e3d8a3?chain=mainnet),
  deny mode with seven conditions, the whole position moved from bin 499 into bins 406 to 410 beside the active bin
  405. The full record is in the library's [PROVENANCE.md](../../docs/PROVENANCE.md).
- **Earlier, signed by the skill itself:** the April 2026 transactions in the history below
  (`0b4a9c7c...`, `85ffba93...` and `0349cbb0...`) were signed by the skill itself, through the signing code its
  `run` and `auto` commands shared, with the builder agent's own wallet (`SP219...D1AY`), in allow mode with no
  post-conditions. They show the router call works. That is not how the skill works now: `run` and `auto` were
  removed on 8 December 2026.

## Security notes

- **Signs nothing.** `plan` prints an unsigned transaction; whoever holds the wallet decides whether to sign it.
- **Deny mode.** The transaction lets the wallet send exactly the pool shares moved and nothing else. No coin leaves
  the wallet: the move happens inside the pool.
- **A floor on every leg.** Each leg asks for at least 99.5% of the shares the core contract is expected to mint, and a
  leg that could claim back less than 99% of the value it moves is refused before anything is printed.
- **Never into the active bin**, the only bin where the pool charges a liquidity fee, so both fee limits are 0.
- **Everything from the chain, the pool included.** The pool contract is the one the core contract itself lists under
  that id (`get-pool-by-id`), never one an API names, and it must be one of Bitflow's own pools (`UNREVIEWED_POOL`), say
  it is that pool (`WRONG_POOL`) and not be paused (`POOL_PAUSED`). Its coins and every amount are read from the chain,
  and a pool run by any core other than the one this plan was checked against is refused (`UNREVIEWED_CORE`).
- **The chain's address is checked.** `HIRO_API` must be https, or http on the same machine; anything else stops the skill.
- **Mainnet only.** All contract addresses are mainnet Stacks.
- **CENTER_BIN_ID (500)**: API unsigned bin IDs converted to contract signed. Verified against on-chain `NUM_OF_BINS`.
- **Router version: v-1-1** at the SM deployer, the current mainnet deployment.

## Known constraints

- Requires `@stacks/transactions` and `commander` at runtime. No wallet package.
- One pool and one whole position per plan, at most 10 held bins: every share moves, or nothing does.
- A position that straddles the price, or holds the active bin, is in range and is not moved.
- The Bitflow App API's pool and position fields are read in both snake_case and camelCase, as restored in April 2026 (see the Day 24 update in the history below); the quotes API's bin fields are read in snake_case only. A field missing from both shapes falls back to a default, such as an active bin of 0, rather than failing.

## History: the April 2026 submission

Everything below is the skill as it was submitted and reviewed in March and April 2026, kept as a record. It then
signed and broadcast moves itself, through `run` and `auto`, with the local wallet of whoever ran them. SmartX never
called those commands, and this library keeps only what SmartX runs, so both were removed on 8 December 2026. The
commands, flags and outputs below that belong to them no longer exist.

### Skill name

HODLMM Move-Liquidity & Auto-Rebalancer

> **Day 24 update (Apr 17, 2026):** Four production bugs discovered during the Day 24 hodlmm-inventory-balancer full-cycle live proof, now fixed in upstream PR [aibtcdev/skills#338](https://github.com/aibtcdev/skills/pull/338) (Arc APPROVED, awaiting merge). This archive now mirrors the post-fix source. Changes:
>
> 1. **Bitflow App API snake_case → camelCase fallbacks restored**: I removed them in `d83755a` per a Day-14 review suggestion ("fail loudly on schema change"). The migration happened in early April 2026 and the skill returned empty pools + 0 positions until the fallbacks were re-added.
> 2. **Route to `move-liquidity-multi` (220-cap) instead of `move-relative-liquidity-multi` (208-cap)**: real positions routinely carry 209-221 bins after prior rebalances. The 208 cap causes `BadFunctionArgument` at Clarity parse.
> 3. **`min-dlp = 1n` for cross-bin rebalance**: DLP shares are bin-price-indexed, so `95% of input` rejects legitimate cross-bin conversions with router err u5001 (NO_RESULT_DATA fold cascade). Router's own value-conservation arithmetic makes `1n` safe; v2 will do price-aware `95% × (price_from/price_to) × amount`. *(Added later: that held only for Bitflow's real pool, and `run` and `auto` took the pool from Bitflow's API and signed in allow mode. v2 was not built; `plan` carries the floor instead, and `run` and `auto` were removed on 8 December 2026.)*
> 4. **`fee: 50000n → 250000n`**, current mempool floor as of Apr 2026; `FeeTooLow` rejections otherwise. TODO for dynamic `get_stx_fees` estimation.
>
> Proof the fixed version works end-to-end: redeploy tx [`0349cbb0…`](https://explorer.hiro.so/txid/0x0349cbb079e0ecaeccd4b53c77b39813ebc7db75f515735bccfa1347b1d53f11?chain=mainnet) on block 7630142 (Apr 17).

### Category

- [x] Trading
- [x] Yield
- [ ] Infrastructure
- [ ] Signals

### What it did

When the active bin drifts away from your LP position, move your liquidity to bins near the current price. One atomic transaction via `move-liquidity-multi`: withdraw from old bins, deposit into new bins, all in a single on-chain call.

**How it works:** The DLMM bin invariant requires Y-only bins below active and X-only bins above. The skill respects this by assigning destinations directionally:
- Source bins below active → spread across offsets `[-spread, 0]`
- Source bins above active → spread across offsets `[0, +spread]`

One contract call. One nonce. Either all bins move or none do.

**Commands:**
- `doctor`: check APIs, wallet, dependencies
- `scan`: read-only position health across all HODLMM pools
- `run`: assess + execute atomic rebalance (dry-run unless `--confirm`; `--force` to recenter in-range positions; `--spread` to control bin distribution)
- `auto`: autonomous rebalancer loop: monitors all pools, auto-executes when drift exceeds threshold
- `install-packs`, no-op

### Why it mattered

Every HODLMM read skill in the competition hits the same wall. They detect drift, score risk, recommend action, then stop. Capital sits in dead bins earning nothing while the active bin moves on without it.

This skill closes the loop. Capital that's out of range earns zero fees. Capital in the active bin earns. The `auto` command makes it autonomous: 24/7 rebalancing with no human intervention.

### Evolution from initial submission

The skill evolved significantly across commits:

| Version | Change |
|---------|--------|
| **Initial** | 2-transaction design: separate withdraw tx + deposit tx, sequential nonces, partial execution risk |
| **Atomic rewrite** | Single `move-relative-liquidity-multi` call: withdraw + deposit in one on-chain tx, zero partial execution risk (`move-liquidity-multi` since April 2026, see the update at the top) |
| **Auto command** | Added autonomous rebalancer loop with configurable interval, drift threshold, per-pool cooldown, and graceful shutdown |
| **Doc alignment** | Full audit against judge checklist: AGENT.md `## Decision order` heading, `IN_RANGE` output documented, `--force`/`--spread` on `run` documented, output contract plan fields corrected, Known constraints updated for ±spread distribution |
| **Review fixes** | DLP slippage protection (min-dlp 95%, fee caps 5%), camelCase API fallbacks removed, router version documented. The first two were reversed in April 2026 (see the Day 24 update above): `min-dlp` went back to 1 share per bin and the fallbacks came back |

### On-chain proof

#### Proof 1: Atomic consolidation (5 bins → active bin)

| Detail | Value |
|--------|-------|
| **Tx** | [0b4a9c7c...](https://explorer.hiro.so/txid/0b4a9c7c386c56787f4fd49f30163059d8ab680240908ee5fa98c309dfb7e724?chain=mainnet) |
| **Before** | Bins 601-606 (6 bins) |
| **After** | Bin 606 only (active bin) |
| **Result** | `(ok (list u496149 u496149 u496149 u496149 u496149))`: **Success** |

#### Proof 2: Atomic multi-bin spread (3 bins → new positions)

| Detail | Value |
|--------|-------|
| **Tx** | [85ffba93...](https://explorer.hiro.so/txid/85ffba93c7aca96818416488671f113bc1bd0b0f1fa1d3b097da82cc9fc7f133?chain=mainnet) |
| **Before** | Bins 603-606 (4 bins) |
| **After** | Bins 601, 602, 603, 606 (spread ±5 from active) |
| **Moves** | bin 603→601, bin 604→602, bin 605→603 |
| **Result** | `(ok (list u845889 u845889 u1653252))`: **Success** |

Both proofs use a **single `move-relative-liquidity-multi` call**: one transaction, one nonce, fully atomic. From April 2026 the skill called `move-liquidity-multi` instead; the redeploy in the Day 24 update is that call on mainnet. All three were signed by the skill itself with the builder agent's own wallet, in allow mode.

### Does this integrate HODLMM?

- [x] Yes: eligible for the HODLMM bonus

Called `move-liquidity-multi` on the DLMM liquidity router (`SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-liquidity-router-v-1-1`). Reads pool state from Bitflow APIs. Converts API unsigned bin IDs to contract signed bin IDs using CENTER_BIN_ID offset (500).

### Registry compatibility checklist

- [x] `SKILL.md` uses `metadata:` nested frontmatter (not flat keys)
- [x] `AGENT.md` starts with YAML frontmatter (`name`, `skill`, `description`)
- [x] `tags` and `requires` are comma-separated quoted strings, not YAML arrays
- [x] `user-invocable` is a quoted string (`"false"`)
- [x] `entry` path is repo-root-relative (no `skills/` prefix)
- [x] `metadata.author` field is present with GitHub username
- [x] All commands output JSON to stdout
- [x] Error output uses `{ "error": "descriptive message" }` format

### Doc/code alignment audit

| # | Issue found | Fix applied |
|---|-------------|-------------|
| 1 | AGENT.md used `## Operating modes` instead of `## Decision order` | Renamed to match judge checklist |
| 2 | `--force` flag accepted by `run` but not in SKILL.md | Documented with usage example |
| 3 | `--spread` flag accepted by `run` but only under `auto` | Documented with usage example |
| 4 | `IN_RANGE` output state missing from output contract | Added full JSON example |
| 5 | Output contract plan showed `new_range: bins: 1` | Corrected to `bins: 11` (±5 spread) |
| 6 | Plan missing `spread`, `stx_balance`, `estimated_gas_stx` | Added to output contract example |
| 7 | Known constraints said "offset 0" | Corrected to ±spread distribution |

**Zero doc/code mismatches remained at the time (April 2026).** Later changes are in the Day 24 update above and in how `run` and `auto` signed, below.

### Review fixes (d83755a)

All 3 findings from BigMac + arc addressed:

| # | Finding | Severity | Fix |
|---|---------|----------|-----|
| 1 | `min-dlp: uintCV(1n)`, no slippage protection | Blocking | `min-dlp` set to 95% of input, `max-x/y-liquidity-fee` capped at 5%. Reversed in April 2026 (see the Day 24 update above): `min-dlp` went back to 1 share per bin, so this finding stayed open for `run` and `auto` until they were removed on 8 December 2026. |
| 2 | Router address differs from API reference | Informational | Code comment documenting v-1-1 at SM deployer with mainnet proof references |
| 3 | camelCase API field fallbacks mask bugs | Suggestion | Removed all camelCase fallbacks from `fetchPools`, `fetchPoolBins`, `fetchUserPositions`, and `doctor`. Snake_case only. Reversed in April 2026 when the API moved to camelCase (see the Day 24 update above). |

### Smoke test results

**doctor**: all checks pass
```json
{"status":"success","action":"doctor","data":{"checks":{"bitflow_pools":{"ok":true},"bitflow_bins":{"ok":true},"hiro_api":{"ok":true},"stx_balance":{"ok":true},"stacks_tx_lib":{"ok":true}}}}
```

**scan**: 8 pools, 2 positions found
```json
{"status":"success","action":"scan","data":{"pools_scanned":8,"positions_found":2,"out_of_range":0}}
```

**run (dry-run)**: atomic plan with directional spread
```json
{"status":"success","action":"run","data":{"decision":"MOVE_NEEDED","mode":"dry-run","plan":{"atomic":true,"spread":5,"moves":[{"from":603,"to_offset":-5,"to_bin":601,"dlp":"1653254"},{"from":604,"to_offset":-4,"to_bin":602,"dlp":"1688004"},{"from":605,"to_offset":-3,"to_bin":603,"dlp":"1688004"}]}}}
```

**run (executed)**: single atomic tx
```json
{"status":"success","action":"run","data":{"decision":"EXECUTED","transaction":{"txid":"85ffba93c7aca96818416488671f113bc1bd0b0f1fa1d3b097da82cc9fc7f133"}}}
```

**run (in-range gate)**: blocks unnecessary moves
```json
{"status":"success","action":"run","data":{"decision":"IN_RANGE","reason":"Position is already in the active range, earning fees. No move needed. Use --force to recenter."}}
```

**auto (single cycle)**: autonomous rebalancer
```json
{"status":"success","action":"auto","data":{"mode":"once","cycle":1,"moves":0,"skipped":0,"errors":0}}
```

### How `run` and `auto` signed, until 8 December 2026

- They read a private key from the environment, or decrypted the local aibtc wallet file with the password passed to
  them, and signed and broadcast the move themselves. `run` asked for `--confirm`; `auto` moved without asking, on a
  loop.
- Each move was one `move-liquidity-multi` call in allow mode, with no post-conditions, a minimum of one share per bin
  (`min-dlp` 1), and the pool and coin contracts taken from Bitflow's API answer. The fee limits they sent were 5% of
  the shares moved, which the core contract compares with a fee counted in coins, so they were not a 5% limit on value.
- They paid a fixed 0.25 STX network fee, refused below 1 STX, and kept a 4 hour cooldown per pool in a file in the
  home directory.
