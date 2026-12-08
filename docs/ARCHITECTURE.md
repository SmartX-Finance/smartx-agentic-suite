# Architecture

## Composition, not features

These skills are not eight separate tools. They are stages in one pipeline, and the interesting behaviour comes from what they feed each other.

The clearest example is `hodlmm-rebalance-arbiter`. It moves no capital and signs nothing. It reads the two signals that `hodlmm-bin-guardian` and `sbtc-proof-of-reserve` each produce on their own, measuring both itself: bin drift, from the pool's bins and the wallet's position on Bitflow, and peg health, from the sBTC contracts on Stacks and the signers' address on Bitcoin. It collapses them into a single verdict of REBALANCE, BLOCKED or IN_RANGE, or DEGRADED when a signal could not be read. That verdict is what a write-capable skill acts on.

The same pattern repeats. `hodlmm-emergency-exit` composes peg safety with bin-range analysis to decide whether to pull everything out. `stacks-alpha-engine` runs proof-of-reserve verification as one stage of a multi gate pipeline before it will plan any write.

Signal producers stay separate from decision makers, and decision makers stay separate from executors. A bad signal cannot directly cause a transaction; it has to pass a gate that was written to distrust it.

## The pipeline

```
   SCAN               VERIFY             DECIDE                  ACT
   ----               ------             ------                  ---
zbg-yield-scout --.
                  |
hodlmm-bin-       +--> sbtc-proof-of- --+--> hodlmm-rebalance- ---> hodlmm-move-
  guardian -------'      reserve        |      arbiter               liquidity
                                        |
                                        +--> stacks-alpha-engine, which decides
                                        |      and builds its own deposit,
                                        |      withdraw and migrate plans
                                        |
                                        '--> hodlmm-emergency- ---> a full
                                               exit                 withdrawal plan

   EXIT ON REQUEST, no verdict needed: zest-collateral-withdraw
```

Some stages were filled only by skills that are now in the [archive](https://github.com/SmartX-Finance/smartx-skills-archive), and they are not in this picture: allocating sBTC between HODLMM and Zest (`sbtc-capital-allocator`), ranking USDCx venues (`usdcx-yield-optimizer`), weighing a migration against its gas (`smart-yield-migrator`), rotating between Hermetica and HODLMM (`hermetica-yield-rotator`), correcting a position's token ratio (`hodlmm-inventory-balancer`), managing a `.btc` name (`bns-agent-manager`), and withdrawing a HODLMM position to the wallet on request, signed by the skill itself (`hodlmm-position-exit`). Where capital should go is answered here by `zbg-yield-scout` and the engine's `scan`, and a move between protocols by the engine's `migrate`. A HODLMM position comes back to the wallet through the engine's `withdraw`, which takes HODLMM liquidity out of every pool at once rather than a chosen one, is refused while the engine's 4 hour window after a rebalance is open, and writes the steps for an agent's wallet to carry out rather than signing them, or through `hodlmm-emergency-exit` when its conditions are met. Nothing in this library corrects a position's token ratio or manages a `.btc` name.

## Protocol coverage

| Protocol | What the suite reads and does |
|---|---|
| **Bitflow HODLMM** | Concentrated liquidity across bins. Pool state, active bin, position range, deposit, withdraw, atomic move |
| **Zest** | Lending supply, yield comparison and taking collateral back out. Borrow paths are USDh only, a constraint proven the hard way |
| **Hermetica** | USDh staking APY, stake and unstake. The silo claim after the cooldown is described to the holder, not built |
| **Granite** | Yield scanning and LP position reads |
| **sBTC** | Peg reserve verification against real BTC backing |

## Data sources

Skills read live state. There is no cached snapshot layer and no indexer of our own.

- **Hiro API** for Stacks chain state, contract reads and transaction status
- **Bitflow app API** for HODLMM pool state and native price data
- **mempool.space** for the Bitcoin chain: the sBTC signers' address, its balance and its recent payouts, read by the reserve check that `sbtc-proof-of-reserve`, `hodlmm-rebalance-arbiter` and `stacks-alpha-engine` each run
- **Protocol contracts directly** through read-only calls where an API would lag or mislead

That last point is a deliberate correctness choice. The DLMM active bin identifier is signed on chain but presented unsigned with an offset by the API, and the Bitflow active-bin cache can lag reality. Skills that care about correctness cross-check on chain before building a transaction rather than trusting the convenience endpoint.

## Skill anatomy

Every skill directory holds four files.

| File | Audience | Purpose |
|---|---|---|
| `SKILL.md` | Agent | Machine-readable definition, the contract an agent loads |
| `AGENT.md` | Agent | Operating instructions, decision rules, thresholds |
| `README.md` | Human | Documentation with worked examples |
| `<name>.ts` | Runtime | TypeScript implementation with a CLI entry point |

The split matters. `SKILL.md` is what an agent reads to decide whether this skill is the right one for a request. `AGENT.md` is what it reads to operate the skill correctly once selected. Keeping them separate is what makes runtime skill selection possible rather than requiring every skill to be pre-wired.

## Relationship to SmartX

[SmartX](https://smartx.finance) is a non-custodial product where a user connects their own wallet, asks in plain language for something to be done with their capital, and signs any resulting transaction themselves. The agent never signs for the user.

This suite is where that product's competence comes from, and the plan-emitting skills described in [SAFETY.md](SAFETY.md) are the shape that model requires: a skill that constructs a transaction and stops, leaving the signature to whoever holds the keys. Every skill here that writes has that shape. The last commands that signed for themselves, the move skill's `run` and `auto`, were removed on 8 December 2026.

The suite also stands alone. Nothing here depends on SmartX, and every skill runs directly from its own CLI.
