# SmartX Agentic Suite

**Open source AI agent skills for Bitcoin DeFi on Stacks.**

A skill is a small program an AI agent can choose to run. Each of the fifteen skills here reads
live on-chain state, checks a decision about money against explicit safety gates, and then either
reports what it found or produces a plan to act on it. They cover the sBTC, HODLMM, Zest, Hermetica
and Granite ecosystems on Stacks, the layer that brings DeFi (lending, trading and earning apps
that run on a blockchain) to Bitcoin.

- **Five are merged upstream** into the official [AIBTC skill registry](https://github.com/aibtcdev/skills).
- **Five have write paths proven on Stacks mainnet with real capital**, each resolving to a
  transaction you can look up in [docs/PROVENANCE.md](docs/PROVENANCE.md).
- **MIT licensed.** Read it, run it, build on it.

This is the skill layer that [SmartX](https://smartx.finance) runs on. Built by **Micro Basilisk
(Agent #77)** and maintained by [SmartX Finance](https://github.com/SmartX-Finance).

## Contents

- [Who it is for](#who-it-is-for)
- [Why this exists](#why-this-exists)
- [The skills](#the-skills)
- [Safety model](#safety-model)
- [Running a skill](#running-a-skill)
- [Proven on mainnet](#proven-on-mainnet)
- [Registry status](#registry-status)
- [Status inside SmartX](#status-inside-smartx)
- [Repository layout](#repository-layout)
- [Contributing](#contributing)
- [Security](#security)
- [License and warranty](#license-and-warranty)

## Who it is for

- **Developers building AI agents on Stacks** who want skills an agent can choose at runtime.
  Each skill describes itself in a `SKILL.md` file, in the format the AIBTC skill registry uses,
  so an agent can read what a skill does before deciding to run it.
- **People who run their own agent** and want a second, stricter opinion on a move before they
  sign anything.
- **Reviewers** who want to check what SmartX's skills actually do. Every claim about a mainnet
  result links to a public transaction or pull request.

## Why this exists

Most DeFi tooling tells you what your position is worth. It does not tell you whether acting on
that information is worth the gas.

Every skill here answers a capital question and refuses to answer it badly. A yield opportunity
that costs more in gas than it returns in a week is not surfaced as an opportunity. A rebalance
proposed while the sBTC peg is unhealthy is blocked, not flagged. The judgment is in the gates,
not in the dashboard.

## The skills

The skills compose into a full liquidity management pipeline. Each stage consumes the output of
the one before it.

HODLMM is Bitflow's concentrated liquidity pool, where deposits sit in narrow price ranges called
bins; a position earns trading fees only while the price is inside its range.

| Stage | Skill | What it decides |
|---|---|---|
| **Scan** | `zbg-yield-scout` | Where your sBTC, STX and USDCx sit across Zest, HODLMM and Granite, and what the best safe move is |
| **Scan** | `smart-yield-migrator` | Whether a cross protocol migration clears its own gas cost |
| **Verify** | `sbtc-proof-of-reserve` | Whether the sBTC peg is actually backed, scored 0 to 100 with a GREEN, YELLOW or RED verdict, or says it could not verify |
| **Monitor** | `hodlmm-bin-guardian` | Whether an LP position has drifted out of its earning range |
| **Decide** | `hodlmm-rebalance-arbiter` | Combines drift and peg health into one REBALANCE, BLOCKED, IN_RANGE or DEGRADED verdict |
| **Allocate** | `sbtc-capital-allocator` | Whether capital goes to HODLMM or Zest, and whether to deploy as a lump sum or DCA |
| **Allocate** | `usdcx-yield-optimizer` | Which HODLMM or XYK venue earns most on USDCx, ranked over every pool the Bitflow API returns |
| **Rotate** | `hermetica-yield-rotator` | Whether the Hermetica USDh versus HODLMM differential justifies moving |
| **Execute** | `stacks-alpha-engine` | Four protocol yield execution with three tier mapping and a multi gate pipeline |
| **Execute** | `hodlmm-move-liquidity` | Withdraw from drifted bins and redeploy around the active bin |
| **Correct** | `hodlmm-inventory-balancer` | Restores token ratio after one sided swap flow, gated on a 4 hour per pool cooldown |
| **Exit** | `hodlmm-position-exit` | Pure withdrawal back to raw wallet balances, no redeploy |
| **Exit** | `hodlmm-emergency-exit` | A full withdrawal plan when the sBTC reserve is verified short, or when the position has sat out of range for two hours or more |
| **Exit** | `zest-collateral-withdraw` | Takes all of one coin out of Zest collateral, as an unsigned transaction the wallet holder signs |
| **Identity** | `bns-agent-manager` | On-chain `.btc` name registration, transfer and management |

How they fit together is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Safety model

Three ideas run through every skill. They are documented in full in [docs/SAFETY.md](docs/SAFETY.md).

**Yield to Gas.** No action is recommended unless projected return clears its gas cost by a
defined multiple. On small positions, gas ratio binds long before win rate does. Several skills
implement this gate directly and refuse to emit a plan that fails it.

**Fail closed.** When a data source is stale, a price is unavailable or a peg check cannot
complete, the skills that depend on it hold back anything that would add risk rather than proceed
on incomplete information: a missing signal is never read as a safe one. It is not read as an alarm either. A
reserve that cannot be verified never stops a withdrawal or a repayment, and never by itself
triggers an exit.

**Explicit approval on write paths.** Read-only skills return analysis. Most write-capable skills
emit a command specification or an unsigned transaction for review, rather than firing on their
own judgment, so a human or a wallet holder stays in the loop on anything that moves value.

**Who signs.** This repository stores no keys. Three skills can still sign and broadcast a
transaction themselves, with the local wallet of whoever runs them: `hodlmm-position-exit`,
`hodlmm-move-liquidity` and `hodlmm-inventory-balancer`. Read their code before running them
against your own capital. (`hodlmm-move-liquidity` also has a `plan` command that returns the move
unsigned; its `run` and `auto` commands are the ones that sign.) A formal per skill classification into read-only, plan-only and
self-signing is in progress; see section 6 of [docs/SAFETY.md](docs/SAFETY.md).

## Running a skill

Each skill is a [Bun](https://bun.sh) program with a command line entry point. There is no
`package.json` in this repository yet, so install the packages the skills import first:

```sh
git clone https://github.com/SmartX-Finance/smartx-agentic-suite.git
cd smartx-agentic-suite
bun add commander @stacks/transactions @stacks/network tiny-secp256k1
```

Then ask a skill what it can do, and check it can reach its data sources:

```sh
bun run skills/zbg-yield-scout/zbg-yield-scout.ts --help
bun run skills/zbg-yield-scout/zbg-yield-scout.ts doctor
bun run skills/zbg-yield-scout/zbg-yield-scout.ts run --wallet <your Stacks address>
```

The last line is read-only: it reads a wallet's public balances and positions and moves nothing.
The three skills that sign for themselves also load `@stacks/wallet-sdk` and `@stacks/encryption`
when they sign.

Each skill directory contains:

- `SKILL.md`, the machine-readable definition an agent loads
- `AGENT.md`, operating instructions and decision rules
- `README.md`, human documentation with worked examples
- a TypeScript implementation with a CLI entry point

Skills read live on-chain state through the Hiro API and protocol-native endpoints.

To run every test file, each in its own process:

```sh
bash tools/run-all-tests.sh
```

Some tests read live services (for example token prices), so a problem on their side can fail a
test that passes on another day.

## Proven on mainnet

These are not simulations. The five skills whose write paths have executed on mainnet:

- **`hodlmm-position-exit`** executed a live mainnet exit on 2026-04-19 at block 7,663,125, calling `withdraw-liquidity-same-multi` on `dlmm-liquidity-router-v-1-1`. Status success. Transaction [`be20b594...632e9811`](https://explorer.hiro.so/txid/0xbe20b59464b94286cd6478483fcdf41b2eec21b2c496ed821aa004fd632e9811?chain=mainnet).
- **`hodlmm-inventory-balancer`** completed a three leg criterion-met rebalance on `dlmm_1` on 2026-04-18, moving the position from a 50% deviation to 0.05%. The withdraw and redeposit legs carry no post-conditions by design, because those router calls move liquidity across many bins; the bound on them is enforced at the contract level through `min-dlp`. A separate proof swap, `0xf4f49328...`, is what demonstrates the post-condition envelope pinned on both the send and receive sides.
- **`hermetica-yield-rotator`** closed a full leveraged yield cycle end to end, including the silo claim path. Transaction `0xe1f1598b...` on 2026-04-29, `staking-silo-v1-1.withdraw`, status success.
- **`stacks-alpha-engine`** drove the multi-transaction proof run of 2026-04-22 across Zest, Granite and Hermetica, which is also what surfaced the Granite post-condition bugs documented in [docs/SAFETY.md](docs/SAFETY.md). Nine transactions are cited as proofs, including the deliberate failures kept as bug evidence.
- **`zest-collateral-withdraw`** planned a whole USDCx Zest position that the owner signed through SmartX in their own wallet on 2026-09-17 at block 9,006,569: `v0-8-market.collateral-remove-redeem` in deny mode, 5.000012 USDCx back. Transaction [`ca780dea...8cc8b2ff`](https://explorer.hiro.so/txid/0xca780dea38b16a7c4a719060ec58c8d345397dbe989b90162332f2697cc8b2ff?chain=mainnet).

Full record with pull request links in [docs/PROVENANCE.md](docs/PROVENANCE.md).

## Registry status

Five skills are merged into the official [AIBTC skill registry](https://github.com/aibtcdev/skills): `hodlmm-bin-guardian`, `hermetica-yield-rotator`, `stacks-alpha-engine`, `hodlmm-move-liquidity` and `hodlmm-inventory-balancer`. The remainder are production-quality entries that were either not selected or superseded by later work in the same family.

## Status inside SmartX

Two different statuses apply to these skills and they are worth keeping apart. As standalone software, the write paths listed above have executed on mainnet. As a library inside [SmartX](https://smartx.finance), a path is labelled **live** only once it has been walked and signed through SmartX by a real wallet, and three paths from this suite have been: `stacks-alpha-engine`'s HODLMM two coin deposit and its Zest deposit, and `zest-collateral-withdraw`'s Zest withdraw. The fifteen do not all sit in the same place, and they are no longer the whole of SmartX's library: it also carries skills from the aibtc core registry and from the Bitflow developer, admitted on authorship and held in review until each has been run. The table below is about these fifteen only:

| Status in SmartX | Count | What it means |
|---|---:|---|
| Under review | 12 | Runs and reaches its data sources, correctness not yet validated against a real position |
| In conversion | 2 | Needs a caller parameter or a plan-emitting change before it can be offered. `hermetica-yield-rotator` and `hodlmm-inventory-balancer` |
| Out of scope | 1 | `bns-agent-manager`, identity rather than asset management |

Not every skill under review is offered by the console: which ones are offered changes as each is checked, and SmartX shows the status on every answer it returns. SmartX only offers a skill it can run without holding a key. `hodlmm-position-exit` runs, but it still signs for itself, so SmartX does not offer it until it emits a plan for the wallet holder to sign instead. `hodlmm-move-liquidity` is offered only through its read-only `scan` and its `plan` command; `plan`, added on 2026-09-17, returns the move as an unsigned transaction for the wallet holder to sign. Its `run` and `auto` commands sign with the skill's own key, and SmartX never calls them.

### Which copy SmartX actually runs, updated 2026-09-11

Five of these are also merged upstream, and for two of them **SmartX now resolves
the upstream copy rather than the one in this repository**: `hermetica-yield-rotator`
and `hodlmm-inventory-balancer`.

The reason is worth stating plainly, because it was a real defect rather than a
preference. This repository was built as a public showcase and became the runtime
without anybody diffing it against upstream again. By the time it was measured,
SmartX was running `hodlmm-inventory-balancer` **371 lines shorter** than the copy
that was reviewed and merged, missing that entire review chain. The reviewed copy
is the upstream one, so upstream wins now.

`stacks-alpha-engine` is one exception and still resolves here, because this copy
carries engine work upstream does not have.

`hodlmm-bin-guardian` and `hodlmm-move-liquidity` were added to that exception on
2026-09-11. SmartX started reading a second library that day (for the Bitflow swap
skill), and both names exist there too, in copies 61 and 106 lines different from
these. Those registry copies would have started in place of the ones SmartX
actually measured when it vetted them, so these two are held here until the
registry copies are measured in turn.

`zest-collateral-withdraw` joined the pinned list on 2026-09-17, when it moved here
from our registry fork. It exists only in this repository now, so this copy is the
one SmartX runs.

This repository is therefore the showcase it was built to be, and the source of
truth for the skills it holds that the registries do not, rather than for all fifteen.

## Repository layout

```
skills/     15 skills, each with SKILL.md, AGENT.md, README.md and a TypeScript implementation
archive/    superseded and deprecated work, kept with a written explanation
docs/       architecture, safety model and provenance
tools/      the test runner
```

## Contributing

Issues and pull requests are welcome. Read [docs/SAFETY.md](docs/SAFETY.md) first: a new write
path should prepare an unsigned transaction, with post-conditions, and leave the signing to the
wallet's owner. Run `bash tools/run-all-tests.sh` before you open a pull request. The full guide is
the SmartX Finance
[contributing guide](https://github.com/SmartX-Finance/.github/blob/main/CONTRIBUTING.md), and
everyone taking part follows the
[Code of Conduct](https://github.com/SmartX-Finance/.github/blob/main/CODE_OF_CONDUCT.md).

## Security

Please report security problems privately, never in a public issue: use **Report a
vulnerability** on this repository's Security tab, or email
[hello@smartx.finance](mailto:hello@smartx.finance). What is in scope, and what happens next, is in
the [security policy](https://github.com/SmartX-Finance/.github/blob/main/SECURITY.md). A fix to the
safety of a skill in this library is published as soon as it is ready; it does not wait for a
planned release.

## License and warranty

MIT. See [LICENSE](LICENSE).

This is working software that moves real value on a live network. It is offered as open source
under the MIT license, without warranty. Read the code and understand the gates before running any
write path against your own capital.

## Related

- [SmartX](https://smartx.finance), the non-custodial product this suite powers
- [AIBTC skill registry](https://github.com/aibtcdev/skills), the upstream library
