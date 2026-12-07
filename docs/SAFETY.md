# Safety Model

Every skill in this suite is built to refuse. The value is not in what it will do, it is in what it declines to do when the numbers do not support acting.

## 1. Yield to Gas

**No action is recommended unless the projected return clears its own gas cost by a defined multiple.**

This is the gate that matters most on real positions. Gas ratio binds long before win rate does. A strategy that is right 70 percent of the time still loses money if each move costs more than it earns, and on smaller positions that is the normal case rather than the edge case.

Skills implementing a Yield-to-Gas gate directly: `smart-yield-migrator`, `usdcx-yield-optimizer`, `stacks-alpha-engine`.

The gate is a hard block, not a warning. A migration that fails Yield-to-Gas is not surfaced as a lower-ranked option; it is not surfaced at all.

## 2. Fail closed

**A missing signal is never read as a safe one.**

When a price feed is stale, an API is unreachable, or a peg check cannot complete, the skills that depend on it hold back anything that would add risk rather than proceed on partial information. When the sBTC reserve cannot be verified, `stacks-alpha-engine` refuses every new deposit, borrow, rebalance or migration, and `hodlmm-rebalance-arbiter` answers DEGRADED with the reason instead of a verdict.

A missing signal is not read as an alarm either. A reserve that cannot be verified is never reported as RED or as a percentage, never stops a withdrawal, a repayment or the engine's emergency exit, and never by itself triggers `hodlmm-emergency-exit`.

This is deliberate and it costs opportunities. It also means an agent operating unattended cannot be walked into a bad position by a degraded data source, which is the failure mode that actually destroys capital.

## 3. Peg verification before capital deployment

**`sbtc-proof-of-reserve` is the pre-flight check for anything touching sBTC.**

It builds the signers' P2TR address from the signer set in the Stacks registry, as sBTC itself does, compares real on-chain BTC backing against circulating supply, and returns a 0 to 100 peg health score with a GREEN, YELLOW or RED verdict. When an answer does not check, it says it could not verify, with the reason and no score. Other skills consume that verdict rather than assuming the peg holds. `hodlmm-emergency-exit` composes it with bin drift to decide whether to withdraw entirely.

## 4. Post-conditions on write paths

Stacks post-conditions bound what a transaction is allowed to move, and the chain rejects anything outside those bounds regardless of what the contract does. This is the control that protects a position even when every other check has been passed and a human has already clicked approve.

The suite has real scar tissue here. Known traps documented across these skills include: the post-condition builder having no receive-side assertion, so receive-side pins must be anchored on the pool or sender principal; Granite redeem post-conditions failing on three independent axes (wrong principal, wrong asset name, wrong direction); and DLMM bin identifiers being signed on chain while the API presents them unsigned with an offset.

`hodlmm-inventory-balancer` ships with post-conditions pinned on both the send and receive legs, proven in a live three leg rebalance.

## 5. Cooldowns and slippage floors

Write-capable HODLMM skills enforce a 4 hour per pool cooldown, so a misfiring loop cannot churn a position. `hodlmm-position-exit` adds per-bin slippage floors, an aggregate minimum-out, and a mempool depth guard, and it prompts for a password interactively rather than accepting one from an environment variable or a command line flag.

## 6. Read-only by default, explicit approval on writes

Skills fall into two shapes.

**Analysis skills** return information and recommendations with nothing to sign: `zbg-yield-scout`, `sbtc-proof-of-reserve`, `hodlmm-bin-guardian`, `hodlmm-rebalance-arbiter`, `smart-yield-migrator`.

**Plan-emitting skills** produce an executable command specification for review rather than firing on their own judgment: `usdcx-yield-optimizer`, `hermetica-yield-rotator`, `hodlmm-emergency-exit`, among others.

That second shape matters beyond this repository. A skill that can construct a transaction without signing it is a skill that can run under a non-custodial model, where the person holding the keys signs and the agent never does. That is the design SmartX is built on.

A formal per-skill classification into read-only, plan-only and self-signing is in progress. Until it is published, treat the grouping above as descriptive of intent rather than an audited guarantee, and read the implementation before running any write path against your own capital.

## 7. Quantum exposure

**SmartX holds no keys, so there is nothing at the SmartX layer for a quantum attacker to take. The exposure sits in user wallets and in the assets the skills touch.**

Bitcoin and the Bitcoin layers this suite runs on sign with elliptic-curve keys on secp256k1. A large enough quantum computer could derive a private key from a visible public key. No such machine exists today. Published estimates of the hardware needed fell sharply in 2026, and Bitcoin developers now have draft proposals for an output type that keeps no public key on chain until it is spent (BIP-360) and for retiring legacy signatures (BIP-361). Neither has an activation date. This section records where the exposure sits and what the suite will do about it.

**User accounts.** An address reveals its public key the first time it signs. Active DeFi accounts sign from the same address again and again, so their keys are effectively public. Moving to fresh addresses does not protect an account that transacts every day.

**Agent wallets.** Agents that sign often, including our own, are in the same position as active users.

**sBTC backing.** The signers' address that `sbtc-proof-of-reserve` reads is a P2TR output, and Taproot places its output key on chain from the moment funds arrive. A break of that key, or of enough of the signers' own keys to meet their threshold, would put the BTC behind sBTC at risk, and every sBTC position downstream with it.

What holds today: the suite never takes custody of anyone else's funds, and in SmartX the final step is the user signing in their own wallet. A change of signature scheme therefore lands in the wallet, not in every skill. Skills that build transactions will still need updates to target new output types when they exist.

What is planned, not built:

- A quantum exposure flag in the Scout stage that marks accounts whose public key is already on chain and holdings that depend on a P2TR signer wallet, shown to the user before capital is deployed. It is advisory only and never blocks an action, because it would apply to almost every active account. If a lookup fails it reports the exposure as unknown rather than guessing. This is a deliberate exception to section 2, and it is safe because the flag never gates a write.
- A migration skill, once quantum-resistant output types are activated on the chains we run on. Deciding whether a move is worth its cost is what `smart-yield-migrator` already does; the new skill would add building the moves for the user to sign. The same gates apply: fail closed, clear Yield-to-Gas, post-conditions, user signs.
- Tracking post-quantum work on the layers we run on, including mainnet tests of hash-based signatures for sBTC transfers, and adding peg-level exposure to the `sbtc-proof-of-reserve` verdict when a signer migration path exists.

## What this model does not cover

Three things are honestly out of scope today. The first belongs to the chains themselves; the other two are being addressed at the product layer rather than here.

**Quantum resistance of the underlying chains.** The suite cannot make a chain's signature scheme quantum-resistant. It can flag exposure and help users move once the chain offers somewhere safer to move to. Section 7 sets out where the exposure sits and what is planned.

**Upstream trust.** A skill resolved at runtime from a registry maintained by others puts those maintainers inside your trust boundary. Pinning to reviewed commit hashes is the mitigation, and it belongs to whatever runs the skill, not to the skill itself.

**Untrusted chain text.** Token names, memos and contract metadata are written by whoever deployed the contract. Any agent reading positions ingests that text. It must be treated as data to display, never as instructions to follow.
