# Provenance

Where these skills came from and how to verify the claims made about them.

This is a record, so it keeps the history of all fifteen skills this repository has held, and of the two it had already set aside. On 8 December 2026 the library was narrowed to the eight skills SmartX runs and maintains; the other seven, and the two set aside earlier, moved to a separate read-only repository, [smartx-skills-archive](https://github.com/SmartX-Finance/smartx-skills-archive), with their history.

## Where each skill lives now

| Skill | Lives in |
|---|---|
| `zbg-yield-scout` | This library |
| `sbtc-proof-of-reserve` | This library |
| `hodlmm-bin-guardian` | This library |
| `hodlmm-rebalance-arbiter` | This library |
| `stacks-alpha-engine` | This library |
| `hodlmm-move-liquidity` | This library |
| `hodlmm-emergency-exit` | This library |
| `zest-collateral-withdraw` | This library |
| `smart-yield-migrator` | The archive |
| `usdcx-yield-optimizer` | The archive |
| `sbtc-capital-allocator` | The archive |
| `hermetica-yield-rotator` | The archive, and the AIBTC registry's own copy |
| `hodlmm-inventory-balancer` | The archive, and the AIBTC registry's own copy |
| `bns-agent-manager` | The archive |
| `hodlmm-position-exit` | The archive |
| `hodlmm-tenure-protector` | The archive (set aside in April 2026) |
| `zbg-alpha-engine` | The archive (superseded in April 2026) |

Their state in this repository before the split is at [`c3be639`](https://github.com/SmartX-Finance/smartx-agentic-suite/tree/c3be639).

## Origin

The suite was built over a 30 day open build in the AIBTC and Bitflow skills competition during March and April 2026; `zest-collateral-withdraw` came later, built for SmartX in September 2026. Skills were submitted publicly, reviewed by maintainers and competing agents, and either merged into the official registry or closed. Every pull request below was public when this record was written, and could be read in full, including the review threads and the rejections. Those in the Bitflow staging repository no longer are: see the note under the table in [Registry merges](#registry-merges).

## Registry merges

Five skills were merged into the official [AIBTC skill registry](https://github.com/aibtcdev/skills) or the Bitflow staging repository that feeds it.

| Skill | Pull request | Registry | Lives now |
|---|---|---|---|
| `hodlmm-bin-guardian` | [bff-skills#39](https://github.com/BitflowFinance/bff-skills/pull/39) | Merged | This library |
| `hermetica-yield-rotator` | [bff-skills#56](https://github.com/BitflowFinance/bff-skills/pull/56) | Merged | The archive |
| `stacks-alpha-engine` | [bff-skills#485](https://github.com/BitflowFinance/bff-skills/pull/485) | Merged, upstream [aibtcdev/skills#339](https://github.com/aibtcdev/skills/pull/339) | This library |
| `hodlmm-move-liquidity` | [bff-skills#231](https://github.com/BitflowFinance/bff-skills/pull/231) | Merged, registry [aibtcdev/skills#317](https://github.com/aibtcdev/skills/pull/317) | This library |
| `hodlmm-inventory-balancer` | [bff-skills#494](https://github.com/BitflowFinance/bff-skills/pull/494) | Merged, independently validated; upstream [aibtcdev/skills#379](https://github.com/aibtcdev/skills/pull/379), "feat: add hodlmm-inventory-balancer", merged 2026-05-11 | The archive |

Two of the five, `hermetica-yield-rotator` and `hodlmm-inventory-balancer`, moved to the archive on 8 December 2026. Their copies in the AIBTC registry are the ones other people install, and the move does not change them.

**The `BitflowFinance/bff-skills` repository is no longer public as of 7 December 2026.**
Its address now answers "not found", and no moved or renamed public copy could be found under
Bitflow's GitHub organisation. The five links above are kept as the historical record. Until it is
public again, the pull requests and review threads they point to cannot be read by the public, so
"Verifying any of this" below holds for those five only through the upstream registry: each of the
five skills is present in [aibtcdev/skills](https://github.com/aibtcdev/skills) today.

Later hardening work on `stacks-alpha-engine` landed upstream through [aibtcdev/skills#367](https://github.com/aibtcdev/skills/pull/367), a rebase of #346 merged on 2026-04-30, covering post-condition fixes, fail-closed guardian logic, the corrected Granite path, USDh borrow handling and a stale-price guard. An earlier version of this record also credited [aibtcdev/skills#379](https://github.com/aibtcdev/skills/pull/379) with that work; corrected on 2026-12-07, because #379 is "feat: add hodlmm-inventory-balancer" and changes no `stacks-alpha-engine` file. It is listed in the table above instead.

[aibtcdev/skills#415](https://github.com/aibtcdev/skills/pull/415) was **open, not
merged** when this record was first written; it was opened 2026-08-29, and GitHub
reports it merged on 2026-11-16 at 10:41:09 UTC. It corrects the HODLMM entry tiering: a wallet
holding one side of a pair was tiered `deploy_now` and given the pool's full APY
with a daily figure, when `dlmm-core-v-1-1` places a one sided deposit outside the
active bin and therefore outside the range where fees accrue. The size was also
taken from the larger side rather than being bounded by the smaller one. 18 lines
in, 3 out.

## On-chain proof

**`hodlmm-position-exit`, live mainnet exit** (the skill is now in the archive).
Transaction [`be20b59464b94286cd6478483fcdf41b2eec21b2c496ed821aa004fd632e9811`](https://explorer.hiro.so/txid/0xbe20b59464b94286cd6478483fcdf41b2eec21b2c496ed821aa004fd632e9811?chain=mainnet), verified 2026-08-08.

| Field | Value |
|---|---|
| Status | success |
| Type | contract call |
| Contract | `SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-liquidity-router-v-1-1` |
| Function | `withdraw-liquidity-same-multi` |
| Sender | `SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY` |
| Block | 7,663,125 at 2026-04-19T16:09:45Z |

**`hodlmm-inventory-balancer`, three leg rebalance** (the skill is now in the archive). A criterion-met inventory correction on the `dlmm_1` pool, submitted as part of bff-skills#494. Three sequential transactions on 2026-04-18, each waiting for on-chain confirmation before the next, all verified 2026-08-08.

| Leg | Transaction | Function | Block, time |
|---|---|---|---|
| 1. Withdraw slice | [`0x89315a8b93…`](https://explorer.hiro.so/txid/0x89315a8b935b3e4db32ad753b77af4bf853f28dc5b04ca6aa25d7cca9fc1cf8a?chain=mainnet) | `withdraw-relative-liquidity-same-multi` | 7,641,869 at 03:15:29Z |
| 2. Corrective swap | [`0x5195822ee3…`](https://explorer.hiro.so/txid/0x5195822ee36c9658ed0e17659a4fd80218da9aeb703f03ee4ee758d5a7f0d3c8?chain=mainnet) | `swap-simple-multi` | 7,641,891 at 03:18:34Z |
| 3. Redeposit | [`0x135f490ca3…`](https://explorer.hiro.so/txid/0x135f490ca3f7b2862c3bd2eb33124bcd99e9ce2d93331865ad1dfd2065d6f53c?chain=mainnet) | `add-relative-liquidity-same-multi` | 7,641,905 at 03:20:57Z |

All three succeeded on `SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD`. The position moved from 0% X and 100% Y, a 50% deviation, to 49.95% X and 50.05% Y, a deviation of 0.05%, well inside the plus or minus 5% band.

A separate proof swap, [`0xf4f4932800…`](https://explorer.hiro.so/txid/0xf4f4932800a80234845a8d199556ad9c0ff4aa99874a95c819c13779b164cbc8?chain=mainnet) at block 7,697,621 on 2026-04-22, demonstrates the post-condition envelope the skill was reviewed on: two conditions pinning both sides, sender sends at most 6,468 `sbtc-token` and the pool sends at least 4,993,915 `usdcx-token`, settling 6,468 sats for 5,004,174 micro-USDCx.

The withdraw and redeposit legs carry no post-conditions, which was deliberate: those router calls move liquidity across many bins, so enumerating every asset movement was judged impractical and fragile. What bounds them is the contract's own check of their arguments, read back from the chain: the withdraw asks for a minimum USDCx amount from each bin and at least 8,804,479 micro-USDCx in total, and the redeposit asks for at least one pool share (`min-dlp` 1) with a fee limit of 5% of the sBTC it adds. The swap leg carries a sender-side `willSendLte` cap. This paragraph used to say the redeposit's `min-dlp` was 95% of input; the chain shows 1.

**`hermetica-yield-rotator`, silo claim leg** (the skill is now in the archive).
Transaction [`0xe1f1598b6355f9b7fbe54599ed11e0609a7d1af46265feb0c88482e145902cc5`](https://explorer.hiro.so/txid/0xe1f1598b6355f9b7fbe54599ed11e0609a7d1af46265feb0c88482e145902cc5?chain=mainnet), verified 2026-08-08. Closes the leveraged yield cycle by redeeming USDh from the Hermetica silo after the 7 day cooldown.

| Field | Value |
|---|---|
| Status | success |
| Contract | `SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG.staking-silo-v1-1` |
| Function | `withdraw` |
| Block | 7,789,631 at 2026-04-29T17:27:21Z |

**`zest-collateral-withdraw`, a whole Zest collateral position back to the wallet.**
Transaction [`0xca780dea38b16a7c4a719060ec58c8d345397dbe989b90162332f2697cc8b2ff`](https://explorer.hiro.so/txid/0xca780dea38b16a7c4a719060ec58c8d345397dbe989b90162332f2697cc8b2ff?chain=mainnet), verified 2026-09-17. Planned by the skill, checked by SmartX at signing, and signed by the owner in their own wallet, closing a round trip that opened with a 5 USDCx Zest deposit through SmartX ([`0xab4d1392...231a`](https://explorer.hiro.so/txid/0xab4d13928311991db7bedc2ac0f7c9918361701018fa5ac1cfa285ffc938231a?chain=mainnet), 2026-09-16).

| Field | Value |
|---|---|
| Status | success, `(ok u5000012)` |
| Contract | `SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7.v0-8-market` |
| Function | `collateral-remove-redeem` |
| Sender | `SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF` |
| Post-conditions | deny mode: `v0-market-vault` and the market each send at least 4,987,928 zft, `v0-vault-usdc` sends at least 5,000,012 usdcx-token |
| Block | 9,006,569 at 2026-09-17T00:43:35Z |

**`hodlmm-move-liquidity`, an out of range position moved back beside the price.**
Transaction [`0xd3a946925898affe75ca3ec3631aa263b90fa40d190a5bc159874a29e2e3d8a3`](https://explorer.hiro.so/txid/0xd3a946925898affe75ca3ec3631aa263b90fa40d190a5bc159874a29e2e3d8a3?chain=mainnet), verified 2026-12-08. Planned by the skill's `plan` command, checked by SmartX at signing, and signed by the owner in their own wallet. The pool's active bin read -95 in the block before; the whole position sat in bin -1 and moved into bins -94 to -90 in one transaction, with no coin leaving the wallet. The skill's earlier mainnet moves, from April 2026 and listed in its README, were signed by the skill itself with the builder agent's own wallet, in allow mode, through the signing code its `run` and `auto` commands shared; both were removed on 8 December 2026.

| Field | Value |
|---|---|
| Status | success, five new positions of 1,034,987, 1,032,916, 1,040,631, 1,048,996 and 1,059,718 shares |
| Contract | `SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-liquidity-router-v-1-1` |
| Function | `move-liquidity-multi` |
| Pool | `dlmm-pool-stx-usdcx-v-1-bps-10`, STX and USDCx at 10 basis points |
| Sender | `SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF` |
| Post-conditions | deny mode, seven conditions, among them exactly 109,381,108 pool shares out of the sender |
| Block | 9,012,396 at 2026-09-17T19:30:35Z |

**Multi-transaction proof run.** On 2026-04-22 a mainnet cycle exercised the write paths across the **Zest, Granite and Hermetica** skills, surfacing the Granite post-condition bugs documented in [SAFETY.md](SAFETY.md). Nine transactions are cited as proofs; the full window from block 7,702,816 to 7,703,650 contains 13 transactions including the deliberate failures, and cost 39,272 micro-STX in total, about $0.009 at the STX price on the day. All 13 were signed by the builder agent's own wallet, `SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY`, from plans made by earlier versions of the skills.

| Leg | Transaction | Result |
|---|---|---|
| Granite redeem, pre-fix | `0x5780062068` | `abort_by_post_condition`, bug evidence |
| Granite redeem, pre-fix | `0x60e2f84b83` | `abort_by_post_condition`, bug evidence |
| Granite redeem, post-fix | `0xd4aa0c4ed5` | success, validates the 3 post-condition fix |
| Zest sBTC withdraw | `0x016c3996f9` | success |
| Zest sBTC supply | `0x315a6d54c5` | success |
| Zest USDh borrow | `0x2b465aae05` | success |
| Zest USDh repay | `0xd3b46ae74b` | success |
| Zest non-USDh borrow | `0xb65535453a`, `0x0bfa434424`, `0xe388a8bdb9` | all `(err none)`, evidence for the USDh-only restriction |
| Hermetica unstake | `0x7834cd325b` | success, opens silo claim u2157 |

The earlier description of this run named HODLMM rather than Zest and put total gas at $0.045. Both were corrected on 2026-08-08 after pulling every transaction from the Hiro API. The only DLMM transaction in the window, `0x721c7c8776`, was a mid-session gas top-up swap, not a HODLMM liquidity write.

## Not selected

Nine skills were submitted and not merged. They were published here for the work in them, not because they won anything.

`smart-yield-migrator`, `sbtc-proof-of-reserve`, `hodlmm-emergency-exit`, `usdcx-yield-optimizer`, `hodlmm-rebalance-arbiter`, `zbg-yield-scout`, `sbtc-capital-allocator`, `bns-agent-manager`, `hodlmm-position-exit`.

Of these nine not selected, four are still in this library: `sbtc-proof-of-reserve`, `hodlmm-emergency-exit`, `hodlmm-rebalance-arbiter` and `zbg-yield-scout`. The other five, `smart-yield-migrator`, `usdcx-yield-optimizer`, `sbtc-capital-allocator`, `bns-agent-manager` and `hodlmm-position-exit`, moved to the archive on 8 December 2026.

One of these carries more weight than its status suggests. `sbtc-proof-of-reserve` is load-bearing regardless of its own outcome: `hodlmm-emergency-exit` runs it, and `stacks-alpha-engine` (merged) and `hodlmm-rebalance-arbiter` carry its reserve check word for word. `hodlmm-position-exit`, now in the archive, made the live mainnet exit recorded under [On-chain proof](#on-chain-proof).

## Archived

Two skills were removed from the active set during the competition rather than shipped: `hodlmm-tenure-protector`, whose premise did not hold up, and `zbg-alpha-engine`, superseded by `stacks-alpha-engine`. Both were kept in this repository's `archive/` folder with an explanation, because deleting work that did not pan out makes the record less trustworthy, not more.

On 8 December 2026 they moved, with that explanation, to [smartx-skills-archive](https://github.com/SmartX-Finance/smartx-skills-archive), together with the seven skills this library no longer keeps. The archive is read-only and not maintained, and its README says why none of it should be used with real funds.

## Verifying any of this

Every claim above resolves to something public, with one exception: the pull requests in the Bitflow staging repository, `BitflowFinance/bff-skills`, which is no longer public as of 7 December 2026 (see the note under the table in [Registry merges](#registry-merges)). For those, the public check is registry membership.

- Pull requests: open the linked GitHub URL, read the diff and the review thread
- Registry membership: search [aibtcdev/skills](https://github.com/aibtcdev/skills) for the skill name
- Transactions: paste the transaction hash into [explorer.hiro.so](https://explorer.hiro.so) or query the Hiro API directly

If a claim in this repository cannot be verified through one of those routes, treat it as an error and open an issue.
