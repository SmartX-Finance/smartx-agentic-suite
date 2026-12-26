---
name: stacks-alpha-engine
description: "Cross-protocol yield planner for Zest, Hermetica, Granite, and HODLMM with 3-tier yield mapping, sBTC Proof-of-Reserve verification, and multi-gate safety pipeline. Returns unsigned instructions; never signs."
metadata:
  author: "cliqueengagements"
  author-agent: "Micro Basilisk (Agent 77), SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY | bc1qzh2z92dlvccxq5w756qppzz8fymhgrt2dv8cf5"
  user-invocable: "false"
  arguments: "doctor | scan | pool-quote | deploy | withdraw | borrow | repay | rebalance | migrate | emergency | install-packs"
  entry: "stacks-alpha-engine/stacks-alpha-engine.ts"
  requires: "wallet, signing, settings"
  tags: "defi, write, mainnet-only, requires-funds, l2"
---

# Stacks Alpha Engine

## What it does

Cross-protocol yield planner covering **all 4 major Stacks DeFi protocols**: Zest v2, Hermetica, Granite, and HODLMM (Bitflow DLMM). Scans 9 tokens (sBTC, STX, USDCx, USDh, sUSDh, aeUSDC, and since 17 September 2026 stSTX, ZEST and LEO; each valued only at a price two live sources agree on, never pegged) across the wallet, reads positions and live yields from all 4 protocols, maps yield opportunities into 3 tiers (deploy now / swap first / acquire to unlock) with **YTG (Yield-to-Gas) profitability ratios**, verifies sBTC reserve integrity at the signers' own Bitcoin address, derived from the sBTC registry's current signer set, checks 5 market safety gates and reports Yield-to-Gas economics without blocking on them, then builds deploy/withdraw/rebalance/migrate/emergency operations as unsigned instructions for the wallet holder to sign. Every write runs a mandatory safety pipeline: Scout -> Reserve -> Guardian -> Executor. The single exception is `emergency`, which bypasses both gates deliberately, so the way out never depends on what the reserve check reads or on whether it can be read. That it runs is not advice to run it: the PoR table says which reading suggests it.

**Protocol coverage:**

| Protocol | Token(s) | Deposit | Withdraw | Debt (borrow/repay) | Method |
|----------|---------|---------|----------|---------------------|--------|
| Zest v2 | STX, sBTC, USDCx (supply), USDh (borrow) | unsigned `supply-collateral-add` call (no price proof; new, empty or same coin accounts with no loan) | `zest_withdraw` | `zest_borrow` / `zest_repay`: USDh only | deploy: call_contract; others MCP native |
| Hermetica | USDh -> sUSDh | `staking-v1-1.stake(amount, affiliate)` | `staking-v1-1.unstake` + `silo.withdraw` | - | call_contract |
| Granite | aeUSDC | `liquidity-provider-v1.deposit` | `.redeem` (ERC-4626 shares) | - | call_contract |
| HODLMM | sBTC, STX, USDCx, USDh, aeUSDC (per pool) | `add-liquidity-simple` | `withdraw-liquidity-simple` | - | Bitflow skill |

**3-tier yield mapping:**

| Tier (`tier` in the JSON) | The report lists it under | Example |
|------|-------------|---------|
| `deploy_now` | "With what you already hold": the coin, or both coins, the option takes is free in the wallet | sBTC, for Zest supply |
| `swap_first` | "Needs a swap from what you hold": the wallet has a coin free that Bitflow trades for the one it takes | USDCx, for Hermetica's USDh stake |
| `acquire_to_unlock` | "Needs a coin that is not free in your wallet": nothing it takes is free in the wallet | aeUSDC, for Granite LP |

## Why agents need it

No other skill covers all 4 Stacks DeFi protocols with working read AND write paths for each. Agents hold different tokens: some have sBTC, others have USDh or aeUSDC. The engine scans whatever you hold and maps every earning path across every protocol, including swap-then-deploy routes with cost estimates. It also handles cross-protocol migration (withdraw from one, deploy to another) and emergency exit across all 4 protocols simultaneously.

## On-chain proof

- **Zest sBTC supply**: [txid b8ec03c3ba85c40840cdc933b61a14faf2a9516e1ce1314d9768228f3328803f](https://explorer.hiro.so/txid/b8ec03c3ba85c40840cdc933b61a14faf2a9516e1ce1314d9768228f3328803f?chain=mainnet), 14,336 zsBTC shares received (block 7,495,066)
- **Zest sBTC supply (refresh)**: [`0x315a6d54…`](https://explorer.hiro.so/txid/0x315a6d54c524aaef4c01834b2fec5b8c5ee4997e79a8f3c344394761276d253d?chain=mainnet), 10,000 sats → 9,995 zsBTC via `v0-4-market.supply-collateral-add` (same contract MCP `zest_supply` routes to)
- **Zest sBTC withdraw**: [`0x016c3996…`](https://explorer.hiro.so/txid/0x016c3996f981ffcf345e11268905e2d3332f1c0e6e188ab2627e07317c0694a6?chain=mainnet), 15,335 zsBTC → 15,342 sats sBTC via `v0-4-market.collateral-remove-redeem`
- **Zest USDh borrow**: [`0x2b465aae…`](https://explorer.hiro.so/txid/0x2b465aae05812d25e4f52799b5f2882b21ca411d892359aba5157dba85d1162a?chain=mainnet), 50M µUSDh borrowed against sBTC collateral via `v0-4-market.borrow`
- **Zest USDh repay**: [`0xd3b46ae7…`](https://explorer.hiro.so/txid/0xd3b46ae74b666af2e06a765d29e30bd2b0341507266827a2140cc4d9e6053fba?chain=mainnet), full 50M µUSDh debt cleared via `v0-4-market.repay`
- **Hermetica staking**: USDh stake via `staking-v1-1.stake`, [`e8b2213d...`](https://explorer.hiro.so/txid/e8b2213d39faf2e9ccfe52bc3cbe33885303aa01c63f93badd3e8a41900a2ecf?chain=mainnet) (block 7,512,730)
- **Hermetica unstake**: sUSDh → silo claim via `staking-v1-1.unstake`, [`0x7834cd32…`](https://explorer.hiro.so/txid/0x7834cd325b986f2db2275b3fe867ca094c3c375d67a77d7f5fb3858d0f94eaad?chain=mainnet), 408,500,348 sUSDh burned → 5.007 USDh in silo claim 2157 (ratio 1.2257, block 7,703,650)
- **Granite aeUSDC deposit**: `liquidity-provider-v1.deposit`, [`205bf3f1...`](https://explorer.hiro.so/txid/205bf3f135c5f1cddd8323c1a1a054f3a63ac81904c4244a763b0ce4b26c3352?chain=mainnet) (block 7,512,722)
- **Granite redeem** (with corrected 3-PC shape): [`0xd4aa0c4e…`](https://explorer.hiro.so/txid/0xd4aa0c4ed51b0951e91bb6680e44bc01da36722525fa7b28c39d98219e3eeba9?chain=mainnet), 4,936,276 lp-token burned → 4,999,538 aeUSDC (ratio 1.0128)
- **HODLMM add-liquidity**: [`f2ffb41e...`](https://explorer.hiro.so/txid/f2ffb41e1f29a5c5ee5fa0df628a700e21bf14a4aabbd334b5f49b98bab9e315?chain=mainnet), dlmm-liquidity-router (block 7,423,687)

## Leveraged-yield pattern

A composition of Zest supply + Zest borrow + Hermetica stake unlocks positive-carry leveraged yield without selling sBTC. Each leg is a supported skill command:

```bash
# ---- enter position ----
deploy   --protocol zest       --token sbtc --amount <collateral_sats>         # supply sBTC to Zest
borrow   --protocol zest       --token usdh --amount <debt_micro_usdh>         # take USDh debt (~7% APR)
deploy   --protocol hermetica  --token usdh --amount <debt_micro_usdh>         # stake: about 7% a year, measured December 2026

# ---- earning the stake yield minus the borrow rate on debt_micro_usdh, sBTC exposure preserved ----

# ---- exit position ----
withdraw --protocol hermetica                                                  # unstake sUSDh → creates a silo claim
# ... wait this wallet's cooldown (read from Hermetica on every scan: 7 days by default in December 2026, up to 30, set per address), then claim via staking-silo-v1-1.withdraw(claim-id) ...
repay    --protocol zest       --token usdh --amount <principal_plus_interest> # close the debt
withdraw --protocol zest                                                       # recover sBTC collateral
```

**Economic rationale:** the carry is the Hermetica stake yield minus the Zest USDh borrow rate, on the borrowed amount, with sBTC price exposure retained on-chain. Measured as the exchange rate's growth since staking-v1-1 was funded, the stake yielded about 7% a year in December 2026, so read both rates on the scan before assuming the carry is positive. Each leg independently validated on mainnet; full cycle intentionally not atomic: if any leg fails, capital sits safely in wallet between legs.

## Safety notes

Stacks Alpha Engine uses a **defense-in-depth** approach. Stacks post-conditions are the standard safety mechanism, but DeFi operations that mint or burn tokens (LP shares, sUSDh) cannot be expressed as sender-side post-conditions. The engine compensates with layered gates that must all pass before any write is planned.

### Post-condition modes per operation

The engine uses `postConditionMode: "deny"` only where the on-chain flow is unambiguous
(fixed, sender-expressible FT movements). For operations with routable fee flows or mint/burn
paths, `"allow"` is paired with an explicit dual-pin envelope so wallet layer and contract
layer enforce the same safety invariants.

| Operation | Mode | Rationale |
|-----------|------|-----------|
| DLMM swap (`swap-simple-multi`) | **allow** + dual-pin | Envelope: `Pc.principal(sender).willSendLte(amount_in)` on input + `Pc.principal(pool).willSendGte(min_out)` on output. Matches the pattern of `hodlmm-inventory-balancer`, now in the [archive](https://github.com/SmartX-Finance/smartx-skills-archive), shown on chain in proof tx [`0xf4f49328…`](https://explorer.hiro.so/txid/0xf4f4932800a80234845a8d199556ad9c0ff4aa99874a95c819c13779b164cbc8?chain=mainnet). Allow mode preserved because protocol/provider fees accrue inside `dlmm-core`'s `unclaimed-protocol-fees` map and bin balances without emitting FT transfer events on the swap tx; the pool-side `willSendGte` pin IS the receive-side fund-safety protection. Empirically Deny + 2 PCs under-specifies stable-stable pools (tx [`0x5986066a…`](https://explorer.hiro.so/txid/0x5986066a93b3c8e6466d4f3f2da33a4fbe3e703fe81ca2dc23b0fe0d5f945531?chain=mainnet) aborted on dlmm_7). |
| Granite `redeem` | **deny** | **FOUR post-conditions**, two per flow. Pool (`state-v1`) sends aeUSDC `gte` shares (receive-side floor) and `lte` shares x 2 (overpayment cap, per @arc0btc's review); wallet sends `lp-token` `gte` shares and `lte` shares (an exact burn band). Two distinct FT flows, so each is bounded on both sides. Upstream's SKILL.md calls this a 3-PC envelope and omits the `lte` on the burn; our code has emitted four for some time, so upstream's wording understates what this skill actually asserts. The on-chain reference tx [`0xd0bb0059…`](https://explorer.hiro.so/txid/0xd0bb0059b72e5f5d75a4dd1bedb12e44e32790567bc282184ca5309641a8f44f?chain=mainnet) carries only two, both floors, and our four are compatible with it. The earlier shape (`lte` on `liquidity-provider-v1` plus `gte: "1"` on wallet receive) aborted on chain in BOTH modes, because FT post-conditions track outflows and the wallet receives aeUSDC rather than sending it. |
| Hermetica `stake` | **deny** | **Diverges from upstream on purpose.** Upstream at the pinned commit uses `allow` here, and its own SKILL.md documents `allow`, so this row read `allow` because it was inherited intact from the merged skill. Both are wrong on chain: measured on 2026-08-28 over the 50 most recent calls to `staking-v1-1`, all **37** `stake` calls used `deny`, none used `allow`, and 36 of 37 succeeded. The one failure aborted with `(err u1)`, a contract-level rejection, not `abort_by_post_condition`, so deny mode was not the cause. The mint appears uncovered inside a successful deny transaction, so a mint is not a transfer and needs no allowance. Reference tx [`0x710afa89…`](https://explorer.hiro.so/txid/0x710afa899f46d6b3a3c1235b4522693cc47e799d723895574b6e8e09686dd098?chain=mainnet). SmartX's adapter also refuses `allow` where it cannot resolve the spent asset, so `allow` would make this path unsignable. |
| Hermetica `unstake` | allow, and this is a KNOWN DEFECT | The stated reason, that a burn is not expressible as a sender post-condition, is FALSE: a burn IS attributed to a sender, so deny is achievable here, and all 25 `unstake` calls in the last 100 transactions used deny. SmartX's adapter refuses allow where it cannot resolve the spent asset, so `withdraw --protocol hermetica` currently produces an instruction SmartX will not put up for signing. Recorded rather than quietly fixed, because changing a post-condition mode is Phase 8 work. |
| Granite `deposit` | **deny** | **Diverges from upstream on purpose**, same reasoning and the same inheritance as Hermetica `stake` above: upstream uses `allow` and documents `allow`. Deny ignores the LP token mint, so only the outgoing aeUSDC needs bounding. |

### What provides safety instead

1. **`--confirm` dry-run gate**: without `--confirm`, every write command returns a preview marked `[DRY RUN]`; with it, the same instructions come back as final. Either way they are unsigned: the engine never signs, and only the wallet holder can.
2. **Guardian (5 gates)**: pool-vs-market divergence <=0.5%, 24h volume >=$10K, gas <=50 STX, a 4h cooldown after any rebalance that blocks every write and not only rebalancing, and a fifth row reporting whether prices were checked. Relay health is checked at the MCP runtime layer. A failure of any of the first four blocks the write; the prices row reads PASS or NOTE and never refuses on its own.
3. **PoR (Proof of Reserve)**: sBTC reserve ratio check. GREEN lets a write on to the guardian, and `withdraw` and `repay` go on to it whatever the reserve reads, since they only take sBTC exposure away. Every other write is refused on YELLOW (99.5-99.9%), on RED (<99.5%, verified), which recommends an emergency withdrawal unless the reserve is only missing from its address (`reserve_left_address: true`, below), and on a reserve that could not be verified (DATA_UNAVAILABLE), which says why and recommends nothing: it is not a finding that sBTC is unbacked. sBTC pays a withdrawal's bitcoin out before it burns the sBTC, so a balance under 99.9% first counts what the signers' address paid out in the last 24 Bitcoin blocks as withdrawals still settling: payouts that cover the whole gap read YELLOW, said as recent payouts that look like a withdrawal settling but cannot yet be told apart from a loss, and only what they leave under 99.5% is RED. A drain is itself a payout: it can read YELLOW while it is under 24 blocks old, never GREEN; once it is older it counts in full, so a drain that leaves the address under 99.5% reads RED unless other payouts still inside the window cover it or its transactions are too many to count (over 200 in those blocks, which reads YELLOW and says so). Bitcoin blocks that pass while Stacks is stopped (more than 6 in a row with no Stacks block) do not count towards the 24, since no withdrawal can finish without one.
4. **YTG economics**: reports 7-day projected yield against the gas estimate on every deploy. Informs, never blocks: whether a small return is worth a fee is the holder's judgement.
5. **Crypto self-test**: every reserve check first derives the signers' address for sBTC's own 2-of-3 test key set and compares it with the address sBTC publishes for it. A mismatch or a throw is `DATA_UNAVAILABLE`, so a broken derivation can never read some other address's balance. `doctor` runs the same test as its first check.

### Additional safety notes

- Swap slippage budget (min-received on DLMM swaps): stable→stable 0.5%, volatile 3%. Configurable per-call. Independent of the guardian divergence gate.
- The minimum received takes each coin at its checked price, so 1,000 USDCx into USDh checked at $0.9866 must bring at least about 1,008.5 USDh at 0.5%, not 995. A dollar coin with no checked price (USDCx, USDh, aeUSDC; aeUSDC never has one) is taken at $1, and the swap's own description says so. The minimum is never above what the prices used imply less the slippage. The only swap first routes today are USDCx to USDh (Hermetica) and USDCx to aeUSDC (Granite), all dollar coins, so no swap first deposit is refused for a missing price; the refusal for a coin with no checked price that is not a dollar coin applies to no route today. An amount too small to set a minimum at all is refused as too small.
- Hermetica unstake waits a cooldown Hermetica sets per address, up to 30 days: the engine reads it for the wallet on every scan, states it, and provides claim instructions.
- Granite LP accepts **aeUSDC only** (not sBTC). Engine correctly routes aeUSDC to Granite.
- Signer rotation guard: the signers' address holding under 50% of the supply is DATA_UNAVAILABLE, not a false RED: that is how an address looks while the signers move the reserve to it, and anyone can send dust to an address. The exception is an address the reserve is known to have reached (it has received at least half the supply in all, under signers in charge once only): the reserve has left it, so it reads YELLOW while that payout is under 24 blocks old (about four hours) and RED after, with `reserve_left_address: true`. It is then gone, or at a kind of address this check does not know: the reason says both, and recommends no withdrawal, since the check cannot tell which. When at least 1% of the supply is still at the address the reason says that too, since the signers left none behind when they moved the reserve in October 2026; the advice is the same.
- Every ratio and percentage of the reserve is cut, never rounded up, so a share under a line is never shown as on it: 99.4996% is `reserve_ratio` 0.994999 and "99.49%", beside RED.
- An unverified reading that trying again cannot cure: sBTC's signers contract listing more transactions than the 200 the check reads (11 in December 2026). The reason says the skill needs updating, `reserve.needs_update` is `true`, and the refusal does not say to try again later. Every other unverified reading says to try again later, and some of those may not pass by waiting either (signers back in a set that was in charge before, for one): a reason that keeps coming back needs a person to look at it, and is still not a reason to withdraw.
- Engine outputs unsigned transaction instructions: it holds no keys and never signs or broadcasts.

## Output contract

All commands output JSON to stdout:

```json
{
  "status": "ok" | "degraded" | "preview" | "refused" | "partial" | "error",
  "command": "scan" | "deploy" | "withdraw" | "rebalance" | "migrate" | "emergency",
  "scout": { "status", "wallet", "available", "balances" (9 tokens), "positions" (4 protocols), "options" (3-tier, each with ytg_ratio + ytg_profitable), "best_move", "break_prices", "data_sources" },
  "reserve": { "signal": "GREEN|YELLOW|RED|DATA_UNAVAILABLE", "reserve_ratio", "score", "sbtc_circulating", "btc_reserve", "signer_address", "reserve_left_address", "needs_update" (present, and true, only when the reserve could not be verified for a reason that trying again cannot cure), "recommendation" },
  "guardian": { "can_proceed", "refusals", "slippage", "volume", "gas", "cooldown", "prices" },
  "action": { "description", "txids", "details": { "instructions": [...] } },
  "refusal_reasons": ["..."],
  "error": "..."
}
```

### A failed read is not a zero

Every upstream read is wrapped so a failure returns nothing rather than throwing,
and a missing balance response used to flow straight into `0`. That made an
unreadable wallet indistinguishable from an empty one, and the report said
"Wallet Total $0" to somebody holding $3.93.

`scout.available` now states which reads returned:

```json
"available": {
  "balances": true,
  "price_sbtc": true,
  "price_stx": true,
  "price_usdcx": true,
  "price_usdh": true,
  "price_aeusdc": false,
  "price_susdh": true,
  "unavailable": [],
  "unpriced": ["aeUSDC: only one live source could price it (Bitflow's pool list does not carry it), and one is not enough"]
}
```

A dollar price is used only when two live sources agree on it: Bitflow's app pool
list and CoinGecko (one batched request per run), less than 3% apart, with
CoinGecko's figure published under 180 seconds ago. sBTC is checked against
Bitcoin's price, so an sBTC that strays from Bitcoin by more than that has no
price rather than a wrong one. The dollar coins are checked like the rest, never
pegged at $1, except as the named fallback for a swap's minimum received (Safety
notes); aeUSDC has no second source and is never priced. For sBTC (checked against Bitcoin) and STX the two sources are independent. For USDCx, USDh, stSTX and LEO, CoinGecko takes its figure from Bitflow's own markets, so there the check catches a frozen or broken feed, not a wrong Bitflow market. Tenero is not
used: on 7 December 2026 its token feed was dead and its `price_usd` frozen about
57% above the market. A throttled CoinGecko answer is a failed read, so every
coin is unpriced for that run.

Rules a consumer can rely on:

- These flags describe the RESPONSE, never the value. A wallet that genuinely
  holds nothing reports `balances: true` with every amount at `0`, and the
  rendered report still shows `$0`.
- When `available.balances` is false, every figure under `scout.balances`
  (`amount`, `usd`, `atomic`, and STX's `locked` and `locked_atomic`) is `null`,
  never `0`, and `scout.options` is empty: no option is sized from a balance
  nobody read. The rendered report prints `unknown` in those cells and says so
  above the table. Only a clean answer counts as read: `stx.balance` and
  `stx.locked` as strings of digits, `fungible_tokens` as a map, and every
  balance the engine reads in it as a string of digits. An empty body or a
  renamed field is a failed read, not an empty wallet.
- A price with no second source agreeing is `null` under `scout.prices` (never
  `0`), and so is the `usd` of any coin held at that price; `available.unpriced`
  names each coin held without one and why. This is not a failed read: it does
  not mark the scan degraded and refuses no write on its own. An option sized from that
  coin has `daily_usd`, `monthly_usd`, `ytg_ratio` and `ytg_profitable` all
  `null`, and with no STX price every option's yield to gas figures are `null`
  (a ratio against a gas cost of $0 would read as free to enter).
  `break_prices.current_sbtc_price_usd` is `null` with no sBTC price. A deposit
  preview of a coin with no price carries `amount_usd` and the two yield
  figures as `null`, and its note says it could not be valued.
- `best_move.idle_capital_usd` counts only coins sitting unused in the wallet:
  sBTC, STX that is not locked in stacking, USDCx, USDh, aeUSDC, ZEST and LEO.
  A position that is already earning is never idle: staked sUSDh, stSTX, STX
  locked in stacking (`scout.balances.stx.locked`), a Zest or Granite supply,
  and HODLMM bins. The report says how much of the STX shown is locked, and no
  option is sized from locked STX.
- `best_move.opportunity_cost_daily_usd` is `null`, not `0`, when the balance
  read failed, and when a rate could not be read while something is idle: the
  headline then names the unread rates and never says nothing pays. `best_move.idle_capital_usd` is `null` in that case AND when a
  price feed died on a coin counted as idle, since the dollar total would
  otherwise understate what is idle. `available.balances === true` does not on
  its own guarantee a number in `idle_capital_usd`.
- sUSDh is valued at Hermetica's live rate (`staking-v1-1.get-usdh-per-susdh`)
  times USDh's checked price, never at 1 USDh each and never with USDh at $1.
  With no USDh price it is not valued and is named in `available.unpriced`. When that read fails,
  `available.price_susdh` is false and the report prints `unknown` for sUSDh and
  for the wallet total. `idle_capital_usd` does not need that rate: sUSDh is a
  stake, never idle.
- `break_prices.hodlmm_range_exit_low_usd` and `_high_usd` are sBTC prices in
  dollars, so they come only from a held pool that prices sBTC in a dollar coin
  (today the three sBTC/USDCx pools), found by pool id and read with that
  pool's own decimals. `break_prices.hodlmm_range_exit_pool` names it. A wallet
  in STX/sBTC only gets null for both and a one-line reason in the report, and
  a price outside the range is reported as earning no fees, never as safe.
  An exit the chain did not answer with a price is `null`, never $0, and
  `break_prices.hodlmm_range_exit_unread` says what came back instead.
- Any unavailable read forces `scout.status` to `degraded`, including
  Hermetica's rate when the wallet holds sUSDh, and a Granite position that
  could not be read. A coin with no checked price does not. The top-level
  `status` is derived from it rather than hardcoded. Counting `data_sources` is
  NOT a substitute: four of eight sources satisfied the old check, so the one
  read carrying the balances could fail while the run still called itself `ok`.
- Writes are refused when `available.balances` is false, because the instruction
  builders size transactions from those numbers. `emergency` is exempt, since it
  is the escape hatch, and carries an INCOMPLETE warning instead.
- Every deposit is checked against what can move: STX locked in stacking is
  taken out first (`scout.balances.stx.locked_atomic`, the same free balance the
  idle figure counts). A deposit larger than that is refused before any network
  gate runs, and the refusal says how much STX is locked. A deposit sized from
  locked STX would fail on chain and cost the fee.
- `positions.granite.state` is `held`, `none` or `unknown`. A supply is read
  from Granite's LP token (`state-v1.get-balance`, the share count in
  `lp_shares`) and a loan from `state-v1.get-user-position`, which holds loans
  only; each settles on its own, and `none` means both came back clean and
  empty. `has_position` is true for a supplier or a borrower (`loan: true`).
  With `unknown`, a Granite withdraw is refused as unread and an emergency exit
  says its Granite leg may be missing; with a loan, the exit says it repays no
  loan.

## Architecture

| Module | Role |
|--------|------|
| **Scout** | Wallet scan (9 tokens), positions (4 protocols), 3-tier yield options, break prices |
| **Reserve** | Signers' address from the registry's signer set, BTC balance, GREEN/YELLOW/RED signal, or DATA_UNAVAILABLE with the reason |
| **Guardian** | Slippage, volume, gas and cooldown gates; prices reported, never a refusal on their own |
| **Executor** | deploy, withdraw, rebalance, migrate, emergency |

## Commands

| Command | Type | Description |
|---------|------|-------------|
| `scan` | read | Full report: 9 tokens, 4 protocols, 3-tier yields, PoR, safety gates |
| `pool-quote` | read | One HODLMM pool now: its price, and the coin mix of its active bin that a two coin deposit matches with no fee. Names no wallet |
| `deploy` | write | Deploy capital to a protocol (with --token flag for specific token) |
| `withdraw` | write | Pull capital from a specific protocol |
| `borrow` | write | Borrow a debt asset against existing Zest collateral (USDh only: leveraged-yield leg) |
| `repay` | write | Repay a borrowed Zest debt asset |
| `rebalance` | write | Withdraw out-of-range HODLMM bins, re-add centered on active bin |
| `migrate` | write | Cross-protocol capital movement (withdraw A + deploy B) |
| `emergency` | write | Withdraw ALL positions across all 4 protocols |
| `doctor` | read | 11 self-tests: crypto vectors, data sources, PoR, all protocol reads |

### pool-quote

```bash
bun run stacks-alpha-engine/stacks-alpha-engine.ts pool-quote --pool-id dlmm_3
```

Added 17 September 2026 for SmartX (`pool-quote.ts`). Reads, in order: the chain tip (`/v2/info`), the pool's
`get-pool-for-add`, its active bin's `get-bin-balances`, and the core's `get-bin-price`. Checks the pool is still
run by `dlmm-core-v-1-1` and still holds the listed coins.

Two numbers, which are not the same thing:
- **`price`**: what one coin is worth in the other (`y_per_x`, `x_per_y`, human units, rounded down to 18 places).
- **`fee_free`**: the pair that matches the active bin's own mix, per one whole coin each way. The two figures are
  rounded DOWN to the other coin's smallest unit, so one of them can be `0` when the true ratio is smaller than
  that (LEO-STX: about 0.0000000011 STX for one LEO). `says` carries the honest wording, "under 0.000001 STX", and
  is the sentence to relay; the raw figures are floors, never quotes. `dlmm-core-v-1-1` `add-liquidity` charges its liquidity fee (`fee_bps`) only in the
  active bin and only on the part of a deposit that does not match this mix. On 17 September dlmm_3's bin held
  about 52 STX per USDCx while the price was about 4 STX per USDCx. `case` is `both`, `only_x` or `only_y` (any of
  the missing coin is unmatched, no per unit figure), or `empty` (no fee on any split).

The fee is not a transfer: it stays in the bin and the depositor receives fewer shares. A pair scaled from the per
unit figure can leave a few smallest units unmatched; measured on sBTC-USDCx, at most 0.0000134 percent of the
deposit. The quote carries `block_height` and `read_at`; the coins of a later deposit land in whichever bin is
active when that transaction confirms. Refusals: a pool id not in the list, or a changed core or coins
(`blocked`); any read that fails (`error`). Both exit 1 and print no quote.

## Write Paths (verified on-chain)

| Protocol | Deposit | Withdraw | Debt (borrow/repay) | Token | Method |
|----------|---------|----------|---------------------|-------|--------|
| Zest v2 | unsigned `supply-collateral-add` | `zest_withdraw` | `zest_borrow` / `zest_repay` (USDh only) | STX, sBTC, USDCx (supply), USDh (borrow) | deploy: call_contract; others MCP native |
| Hermetica | `staking-v1-1.stake(uint, optional buff)` | `staking-v1-1.unstake(uint)` + `silo-v1-1.withdraw(uint)` | - | USDh/sUSDh | call_contract |
| Granite | `lp-v1.deposit(assets, principal)` | `lp-v1.redeem(shares, principal)` | - | aeUSDC | call_contract |
| HODLMM | `add-liquidity-simple` | `withdraw-liquidity-simple` | - | per pool pair | Bitflow skill |

All 4 protocols have **zero trait_reference** requirements in their write paths.

## Safety Pipeline (every write)

1. **Scout** reads wallet (9 tokens) + 4 protocols + yields + prices + YTG ratios
2. **Reserve (PoR)** checks whether sBTC is fully backed by real BTC (the thresholds are in the next table)
3. **Guardian** checks 5 gates: pool-vs-market divergence (<=0.5%), volume (>=$10K), gas (<=50 STX), cooldown (4h), and a prices row that informs and never refuses. Relay health deferred to MCP runtime.
4. **YTG economics** reports 7d projected yield against gas cost (informs, does not refuse)
5. All pass -> **Executor** outputs transaction instructions
6. Any fail -> refuse with specific reasons, no transaction

### PoR Signal Thresholds

| Reserve Ratio | Signal | Engine Action |
|---------------|--------|---------------|
| >= 99.9% | GREEN | Plan writes normally |
| 99.5-99.9%, counting payouts of the last 24 Bitcoin blocks, or a gap whose payouts are too many to count (over 200 transactions in those blocks) | YELLOW | Refuse writes that add sBTC exposure; withdraw and repay go through |
| < 99.5% after that count, verified below its backing (the row below is the exception) | RED | Refuse writes that add sBTC exposure, emergency withdrawal recommended; withdraw and repay go through |
| < 50% at an address the reserve is known to have reached, after that count | RED, `reserve_left_address: true` | Refuse writes that add sBTC exposure; no withdrawal advice, since the reserve is gone or moved and the check cannot tell which; withdraw and repay go through |
| Not verified, or < 50% at an address the reserve is not known to have reached | DATA_UNAVAILABLE | Refuse writes that add sBTC exposure, say why; no withdrawal advice; withdraw and repay go through |

## Emergency Exit Coverage

| Risk | Detection | Exit Path |
|------|-----------|-----------|
| HODLMM out of range | Guardian: active bin vs user bins | `withdraw-liquidity-simple` |
| sBTC reserve verified below its backing | PoR: RED without `reserve_left_address` (PoR Signal Thresholds, above) | `emergency`: withdraw from all 4 protocols |
| sBTC reserve missing from its address, or not verified | PoR: RED with `reserve_left_address: true`, or DATA_UNAVAILABLE (same table) | None on that alone: add nothing, and no withdrawal is advised |
| Hermetica unstake | Manual | `staking-v1-1.unstake` + claim after the wallet's cooldown |
| Zest rate drops | Scout: live utilization read | `zest_withdraw` + redeploy (same gates: waits for a GREEN reserve) |
| Signer key rotation | PoR: the signers' address holds < 50% and is not known to have held more | None: it reads DATA_UNAVAILABLE, the row above |

## Known constraints

### Granite Borrower Path (Blocked)
Granite `borrower-v1.add-collateral` requires `trait_reference`: blocked by MCP. The engine uses the **LP deposit path** (aeUSDC supply) which works without trait_reference.

### Zest borrow/repay asset restriction (USDh only)
`zest_borrow` via MCP succeeds only for USDh. Probes against USDCx, wSTX, and stSTX on the same wallet + sBTC collateral + cap-debt headroom all return `abort_by_response (err none)` on `v0-4-market.borrow`. Suspected root cause: upstream MCP routing gap around `borrow-helper-v2-1-7` (the Pyth oracle fee wrapper). The skill refuses non-USDh borrow with `zest borrow does not accept <token>. Valid: usdh` to save gas rather than broadcast known-failing txs. Tracked separately from this skill; if/when fixed upstream, `validTokens_borrowRepay` can be widened without further code changes.

### Hermetica Minting (Blocked)
Hermetica `minting-v1.request-mint` requires 4x `trait_reference`. Workaround: swap via Bitflow DLMM router (`dlmm-swap-router-v-1-1.swap-simple-multi`) then stake. The engine generates executable `call_contract` instructions for both steps.

### Non-Atomic Multi-Step
Swap-then-deploy and rebalance operations are 2+ transactions. If tx 1 confirms but tx 2 fails, capital sits safely in wallet.

### Hermetica Cooldown
Unstaking sUSDh creates a claim. USDh is available after this wallet's cooldown (read from Hermetica on every scan: 7 days by default in December 2026, up to 30, set per address) via `staking-silo-v1-1.withdraw(claim-id)`. The engine reads it with `staking-state-v1.get-custom-cooldown`.

## Data Sources (12+ live reads)

| Source | Data |
|--------|------|
| Hiro Stacks API | STX + 5 FT balances, contract reads |
| Bitflow App API and CoinGecko | Dollar prices, used only when the two agree within 3% |
| Bitflow HODLMM API | Pool APR, TVL, volume, token prices |
| mempool.space | BTC balance at the signers' address |
| Zest v2 Vault | Supply position, utilization, interest rate |
| Hermetica staking-v1-1 | Exchange rate (USDh/sUSDh), staking status |
| Granite state-v1 | LP params, IR params, user position, utilization |
| HODLMM Pool Contracts | User bins, balances, active bin (16 pools) |
| sbtc-registry | The current signer set and threshold (`get-current-signer-data`) |
| sbtc-token | Total sBTC supply |
| DLMM Core | Bin price calculations |

## Dependencies

- `commander` (CLI parsing, registry convention)
- `tiny-secp256k1` (elliptic curve point addition for PoR)
- Node.js built-ins: `crypto` (SHA-256, HMAC-SHA512), `os`/`path`/`fs` (cooldown state)

### Why `tiny-secp256k1`?

The sBTC Proof-of-Reserve module derives the address that holds sBTC's bitcoin from the signer set registered on Stacks, as sBTC itself does since signer release 1.4.0: each signer key moved along the public derivation m/0/0, an m-of-n script over the results, and one script leaf under a fixed internal key nobody can sign for. That needs elliptic curve point addition, which Node.js `crypto` does not expose: `tiny-secp256k1` gives `pointAddScalar()`, `xOnlyPointAddTweak()` and `isPoint()`. The registry's aggregate key is not used: it names an older address the signers emptied on 20 October 2026.

## Doctor Self-Tests (11 checks)

1. Signer address derivation on sBTC's own test key set (a failure here is critical)
2. sBTC registry signer set
3. Hiro Stacks API
4. Checked prices (Bitflow and CoinGecko agree)
5. Bitflow HODLMM API
6. mempool.space
7. sBTC Proof of Reserve (full golden chain)
8. Zest v2 sBTC Vault
9. Hermetica Staking (exchange rate read)
10. Granite Protocol (aeUSDC LP params)
11. HODLMM Pool Contracts

## x402 Paid Endpoints

Stacks Alpha Engine is free to run from the registry. For agents that want instant results without running 12+ API calls, paid x402 endpoints are available:

| Endpoint | What you get | Price | Pays back in |
|----------|-------------|-------|-------------|
| `/scan` | Full 7-section report: wallet, positions, 3-tier yields with YTG, PoR, break prices, safety gates | 500 sats | ~5 min of yield difference |
| `/reserve` | sBTC Proof-of-Reserve check: GREEN/YELLOW/RED signal with reserve ratio | 100 sats | Avoiding one bad trade |
| `/break-prices` | HODLMM range exit prices + safety buffer | 200 sats | One rebalance save |
| `/guardian` | 5-gate pre-flight safety check | 100 sats | One blocked bad tx |

All endpoints return the same JSON output as the CLI. x402 protocol shows price before payment, no surprises. Revenue flows to `SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY` (Micro Basilisk, Agent #77).

## Disclaimers

### Financial Disclaimer
Stacks Alpha Engine provides data-driven yield analysis for informational purposes only. This is not financial advice. Users are solely responsible for their own investment decisions. Past yields do not guarantee future returns. Smart contract risk, impermanent loss, and sBTC peg failure are real possibilities.

### Accuracy Disclaimer
Data is live but not guaranteed. Yield rates are based on trailing 24h volume and may not reflect future returns. Hermetica APY is the exchange rate's growth since a rate recorded shortly after staking-v1-1 was funded, annualised; if the rate cannot be read, Hermetica is left out rather than given a stand-in yield. The engine reads 12+ data sources; if any are unavailable, output may be incomplete (status: "degraded").

## Origin

Winner of AIBTC x Bitflow Skills Pay the Bills competition.
Original author: @cliqueengagements
Competition PR: https://github.com/BitflowFinance/bff-skills/pull/485 (the repository is no longer public as of 7 December 2026, see [PROVENANCE](../../docs/PROVENANCE.md))

## Depositing both sides of a HODLMM pool

A HODLMM pool holds two tokens. `--amount` names how much of `--token` to
deposit, and `--counter-amount` names how much of the pool's other token to
deposit alongside it:

```
deploy --protocol hodlmm --pool-id dlmm_1 --token sbtc --amount 100000 --counter-amount 5000000
```

Both amounts are in the smallest unit of their own token, digits only. No
exponent, no hex, no decimal point: those are rejected rather than converted,
because a typo that becomes a different amount of somebody's money is worse than
an error message.

**Neither amount is ever inferred from a wallet balance.** Without
`--counter-amount` the deposit is one sided and only the named token moves. This
is not a default that happens to be conservative, it is the rule: an amount moves
because somebody named it.

Other constraints, all enforced before anything is built:

- `--token` must be one of the two tokens the chosen pool actually holds. A token
  the protocol accepts in general is not enough.
- A one sided deposit is spread over five bins, so an amount below 5 is refused
  rather than building five bins of zero. Any remainder that five bins cannot
  divide evenly stays in your wallet and is reported.
- `--counter-amount` is ignored by zest, hermetica and granite, which take one
  asset.
- `migrate` does not accept `--counter-amount`. Its deposit is sized from an
  amount that has not arrived yet, so a second side cannot be checked.
