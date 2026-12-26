# Safety Model

Every skill in this suite is built to refuse. The value is not in what it will do, it is in what it declines to do when the numbers do not support acting.

## 1. Yield to Gas

**A move is weighed against what it costs to make, and both numbers are put in front of whoever decides.**

This is the figure that matters most on real positions. Gas ratio binds long before win rate does. A strategy that is right 70 percent of the time still loses money if each move costs more than it earns, and on smaller positions that is the normal case rather than the edge case.

In this library `stacks-alpha-engine` computes it: on every option it lists and every deploy it builds, the yield a week would bring against the gas to enter, with any option under three times the gas marked.

It informs and never blocks. Whether a small return is worth a fee is the holder's judgement, so an option that fails the ratio is still shown, with the ratio beside it, rather than hidden or refused. Two skills that used it as a profit gate before recommending a move, `smart-yield-migrator` and `usdcx-yield-optimizer`, are now in the [archive](https://github.com/SmartX-Finance/smartx-skills-archive).

## 2. Fail closed

**A missing signal is never read as a safe one.**

When a price feed is stale, an API is unreachable, or a peg check cannot complete, the skills that depend on it hold back anything that would add risk rather than proceed on partial information. When the sBTC reserve cannot be verified, `stacks-alpha-engine` refuses every new deposit, borrow, rebalance or migration, and `hodlmm-rebalance-arbiter` answers DEGRADED, its verdict for a signal it could not read, with the reason, never REBALANCE, BLOCKED or IN_RANGE.

A missing signal is not read as an alarm either. A reserve that cannot be verified is never reported as RED or as a percentage, never stops a withdrawal, a repayment or the engine's emergency exit, and never by itself triggers `hodlmm-emergency-exit`.

Where the chain is read from is checked too. The skills that let whoever runs them choose that address (`HIRO_API`) take only https, or http to the same machine, and stop before reading otherwise: over plain http anyone on the way could change what a person is told they hold and what they are asked to sign.

This is deliberate and it costs opportunities. It also means an agent operating unattended cannot be walked into a bad position by a degraded data source, which is the failure mode that actually destroys capital.

## 3. Peg verification before capital deployment

**`sbtc-proof-of-reserve` is the pre-flight check for anything touching sBTC.**

It builds the signers' P2TR address from the signer set in the Stacks registry, as sBTC itself does, compares real on-chain BTC backing against circulating supply, and returns a 0 to 100 peg health score with a GREEN, YELLOW or RED verdict. When an answer does not check, it says it could not verify, with the reason and no score. An address holding under half the supply reads RED only when the reserve is known to have reached it and left; otherwise it may be one the signers are still filling, and it is not read. That RED, a reserve missing from its address, says it is gone or moved, which the check cannot tell apart, so it stops new deposits and advises no exit. Other skills consume that verdict rather than assuming the peg holds. `hodlmm-emergency-exit` composes it with bin drift to decide whether to withdraw entirely.

## 4. Post-conditions on write paths

Stacks post-conditions bound what a transaction is allowed to move, and the chain rejects anything outside those bounds regardless of what the contract does. This is the control that protects a position even when every other check has been passed and a human has already clicked approve.

The suite has real scar tissue here. Known traps documented across these skills include: the post-condition builder having no receive-side assertion, so receive-side pins must be anchored on the pool or sender principal; Granite redeem post-conditions failing on three independent axes (wrong principal, wrong asset name, wrong direction); and DLMM bin identifiers being signed on chain while the API presents them unsigned with an offset.

The plans SmartX has had signed from this library are built in deny mode, so the chain refuses any movement their conditions do not name. Five have been signed on mainnet, all in September 2026 and each read back from the chain as deny mode: `stacks-alpha-engine`'s HODLMM two coin deposit ([`d9f18506...a78611b3`](https://explorer.hiro.so/txid/0xd9f185062b7e204f64bce3d682edac9850fa464597939f6adf8560a1a78611b3?chain=mainnet)), its Zest deposit and its Hermetica stake ([`1572f9db...19382d02`](https://explorer.hiro.so/txid/0x1572f9db3ad95a94100ad34acde78a68ebe2011b3552e417cd7f4df819382d02?chain=mainnet)), `zest-collateral-withdraw`'s Zest withdraw, and `hodlmm-move-liquidity`'s move. The Zest deposit and withdraw and the move are recorded in [PROVENANCE.md](PROVENANCE.md).

## 5. Cooldowns and slippage floors

Two skills that can write keep a cooldown, so a misfiring loop cannot churn a position. Each keeps its own, in its own state file in the home directory of whoever runs it, so one skill's window never holds back another's. The figures, read from the code:

| Skill | Cooldown | How it is counted |
|---|---|---|
| `stacks-alpha-engine` | 4 hours | One window for every pool, started when `rebalance --confirm` returns its instructions, whether or not they are then signed or land. Until it passes, `deploy`, `withdraw`, `rebalance`, `migrate`, `borrow` and `repay` are all refused, previews included, so a withdrawal or a repayment waits too. Only `emergency`, which takes everything out, skips it |
| `hodlmm-emergency-exit` | 30 minutes | One window for every pool, from the last exit plan it built |
| `zest-collateral-withdraw` | None | |
| `hodlmm-move-liquidity` | None | `plan` neither checks nor starts one. The 4 hour window per pool belonged to the earlier `run` and `auto` commands, which signed for themselves and were removed on 8 December 2026 |

`hodlmm-bin-guardian` keeps no window. Until version 2.2.0 it reported a 4 hour one read from a file nothing in this library writes, so it never held anything back.

Slippage floors are each skill's own. `hodlmm-move-liquidity`'s `plan` asks the pool for at least 99.5% of the shares it expects each leg to mint, and refuses a move that could claim back less than 99% of the value moved; `zest-collateral-withdraw` sets the coin it expects back as a minimum the vault itself enforces, and repeats it as a deny mode condition. The move skill's earlier `run` and `auto` commands asked for only one share per bin and signed in allow mode with no post-conditions; they were removed on 8 December 2026.

## 6. Read-only by default, explicit approval on writes

Skills fall into two shapes, and none signs.

**Analysis skills** return information and recommendations with nothing to sign: `zbg-yield-scout`, `sbtc-proof-of-reserve`, `hodlmm-bin-guardian`, `hodlmm-rebalance-arbiter`.

**Plan-emitting skills** produce an unsigned transaction, or a command for a wallet tool to build into one, for review rather than firing on their own judgment: `stacks-alpha-engine`, `hodlmm-emergency-exit`, `zest-collateral-withdraw`, and `hodlmm-move-liquidity` through its `plan` command. Whoever holds the wallet signs; the skill never does.

**No skill signs for itself.** None signs or broadcasts a transaction, or holds or asks for a private key, a recovery phrase or a wallet password, and `tools/no-signing.test.ts` checks for it. That test reads the TypeScript and JavaScript under `skills/` (not shell or Python files, of which there are none, nor installed packages) and fails on a known call that builds, signs or broadcasts a transaction, the node's broadcast endpoint, a wallet or encryption package, a wallet file, any mention of a private or secret key, a mnemonic, a seed or recovery phrase, a password or a passphrase, an environment read other than `HIRO_API`, `HOME` and `EMERGENCY_EXIT_TEST_HOME`, or a program started any way other than `bun run` on a script named in a variable, whose value it does not check. It checks names, so it is a guard rather than a proof. Three skills once could sign. `hodlmm-move-liquidity` signed with the local wallet of whoever ran its `run` and `auto` commands, unlocked through wallet packages this repository never pinned; both commands were removed on 8 December 2026. `hodlmm-inventory-balancer` and `hodlmm-position-exit`, which also signed for themselves, moved to the [archive](https://github.com/SmartX-Finance/smartx-skills-archive) that day. [Who signs](../README.md#safety-model) in the README says what each write command returns.

The plan-emitting shape matters beyond this repository. A skill that can construct a transaction without signing it is a skill that can run under a non-custodial model, where the person holding the keys signs and the agent never does. That is the design SmartX is built on.

A formal per-skill classification into read-only and plan-only is in progress. Until it is published, treat the grouping above as descriptive of intent rather than an audited guarantee; the one part a test checks is that no skill's code names a known way to sign, broadcast or reach a wallet's secrets. Read a plan before you sign it.

## 7. Quantum exposure

**SmartX holds no keys, so there is nothing at the SmartX layer for a quantum attacker to take. The exposure sits in user wallets and in the assets the skills touch.**

Bitcoin and the Bitcoin layers this suite runs on sign with elliptic-curve keys on secp256k1. A large enough quantum computer could derive a private key from a visible public key. No such machine exists today. Published estimates of the hardware needed fell sharply in 2026, and Bitcoin developers now have draft proposals for an output type that keeps no public key on chain until it is spent (BIP-360) and for retiring legacy signatures (BIP-361). Neither has an activation date. This section records where the exposure sits and what the suite will do about it.

**User accounts.** An address reveals its public key the first time it signs. Active DeFi accounts sign from the same address again and again, so their keys are effectively public. Moving to fresh addresses does not protect an account that transacts every day.

**Agent wallets.** Agents that sign often, including the builder agent's own wallet, are in the same position as active users. That wallet holds only the agent's own funds, never a user's.

**sBTC backing.** The signers' address that `sbtc-proof-of-reserve` reads is a P2TR output, and Taproot places its output key on chain from the moment funds arrive. A break of that key, or of enough of the signers' own keys to meet their threshold, would put the BTC behind sBTC at risk, and every sBTC position downstream with it.

What holds today: the suite never takes custody of anyone else's funds, and in SmartX the final step is the user signing in their own wallet. A change of signature scheme therefore lands in the wallet, not in every skill. Skills that build transactions will still need updates to target new output types when they exist.

What is planned, not built:

- A quantum exposure flag in the Scout stage that marks accounts whose public key is already on chain and holdings that depend on a P2TR signer wallet, shown to the user before capital is deployed. It is advisory only and never blocks an action, because it would apply to almost every active account. If a lookup fails it reports the exposure as unknown rather than guessing. This is a deliberate exception to section 2, and it is safe because the flag never gates a write.
- A migration skill, once quantum-resistant output types are activated on the chains we run on. Weighing whether a move is worth its cost is what the engine's yield to gas figure already does; the new skill would add building the moves for the user to sign. The same gates apply: fail closed, clear Yield-to-Gas, post-conditions, user signs.
- Tracking post-quantum work on the layers we run on, including mainnet tests of hash-based signatures for sBTC transfers, and adding peg-level exposure to the `sbtc-proof-of-reserve` verdict when a signer migration path exists.

## What this model does not cover

Three things are honestly out of scope today. The first belongs to the chains themselves; the other two are being addressed at the product layer rather than here.

**Quantum resistance of the underlying chains.** The suite cannot make a chain's signature scheme quantum-resistant. It can flag exposure and help users move once the chain offers somewhere safer to move to. Section 7 sets out where the exposure sits and what is planned.

**Upstream trust.** A skill resolved at runtime from a registry maintained by others puts those maintainers inside your trust boundary. Pinning to reviewed commit hashes is the mitigation, and it belongs to whatever runs the skill, not to the skill itself.

**Untrusted chain text.** Token names, memos and contract metadata are written by whoever deployed the contract. Any agent reading positions ingests that text. It must be treated as data to display, never as instructions to follow.
