# SmartX Agentic Suite

**Open source AI agent skills for Bitcoin DeFi.**

A skill is a small program an AI agent can choose to run. Each of the eight skills here reads
live on-chain state, checks a decision about money against explicit safety gates, and then either
reports what it found or produces a plan to act on it. DeFi means lending, trading and earning
apps that run on a blockchain. These skills run today on Stacks, one of Bitcoin's layers, with
more to follow, and cover sBTC, Bitflow's HODLMM pools, Zest, Hermetica and Granite there. The
SmartX app does not offer Granite yet; the library itself still reads it.

- **This library keeps only what SmartX runs and maintains.** All eight are in
  [SmartX](https://smartx.finance)'s skill list. Seven skills SmartX no longer keeps moved to the
  [archive](#the-archive) on 8 December 2026.
- **Three are merged upstream** into the official [AIBTC skill registry](https://github.com/aibtcdev/skills).
- **Three have write paths proven on Stacks mainnet with real capital**, each resolving to a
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
- [The archive](#the-archive)
- [Repository layout](#repository-layout)
- [Contributing](#contributing)
- [Security](#security)
- [License and warranty](#license-and-warranty)

## Who it is for

- **Developers building AI agents for Bitcoin DeFi** who want skills an agent can choose at
  runtime. Each skill describes itself in a `SKILL.md` file, in the format the AIBTC skill
  registry uses, so an agent can read what a skill does before deciding to run it.
- **People who run their own agent** and want a second, stricter opinion on a move before they
  sign anything.
- **Reviewers** who want to check what SmartX's skills actually do. Every claim about a mainnet
  result links to a public transaction or pull request.

## Why this exists

Most DeFi tooling tells you what your position is worth. It does not tell you whether acting on
that information is worth the gas.

Every skill here answers a capital question and refuses to answer it badly. A yield opportunity
is shown with what it costs to enter next to what it would earn in a week, so a fee that eats the
return is plain before anyone signs. A rebalance proposed while the sBTC peg is unhealthy is
blocked, not flagged. The judgment is in the gates, not in the dashboard.

## The skills

The skills compose into a liquidity management pipeline. Each stage consumes the output of the
one before it.

HODLMM is Bitflow's concentrated liquidity pool, where deposits sit in narrow price ranges called
bins; a position earns trading fees only while the price is inside its range.

| Stage | Skill | What it decides |
|---|---|---|
| **Scan** | `zbg-yield-scout` | Where your sBTC, STX and USDCx sit across Zest, HODLMM and Granite, and what the best safe move is |
| **Verify** | `sbtc-proof-of-reserve` | Whether sBTC is backed by the bitcoin at its signers' address, scored 0 to 100 with a GREEN, YELLOW or RED verdict, or says it could not verify |
| **Monitor** | `hodlmm-bin-guardian` | Whether an LP position has drifted out of its earning range |
| **Decide** | `hodlmm-rebalance-arbiter` | Combines drift and peg health into one REBALANCE, BLOCKED, IN_RANGE or DEGRADED verdict |
| **Plan** | `stacks-alpha-engine` | Deposits, withdrawals and moves across four protocols, through three tier mapping and a multi gate pipeline, as plans the wallet holder signs |
| **Plan** | `hodlmm-move-liquidity` | The move of an out of range position back beside the price, as an unsigned transaction the wallet holder signs |
| **Exit** | `hodlmm-emergency-exit` | A full withdrawal plan when the sBTC reserve is verified short, or when the position has sat out of range for two hours or more |
| **Exit** | `zest-collateral-withdraw` | Takes all of one coin out of Zest collateral, as an unsigned transaction the wallet holder signs |

How they fit together is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Safety model

Three ideas run through this library. They are documented in full in [docs/SAFETY.md](docs/SAFETY.md).

**Yield to Gas.** A move is weighed against what it costs. `stacks-alpha-engine` reports, on
every option it lists and every deploy it builds, the yield a week would bring against the gas to
enter, and marks any option where that yield is under three times the gas. It informs and never
blocks: whether a small return is worth a fee is the holder's call. On small positions, gas ratio
binds long before win rate does.

**Fail closed.** When a data source is stale, a price is unavailable or a peg check cannot
complete, the skills that depend on it hold back anything that would add risk rather than proceed
on incomplete information: a missing signal is never read as a safe one. It is not read as an alarm either. A
reserve that cannot be verified never stops a withdrawal or a repayment, and never by itself
triggers an exit.

**Explicit approval on write paths.** Read-only skills return analysis. Every write-capable skill
returns an unsigned transaction, or a command for a wallet tool to build one, for review; none acts
on its own judgment, so whoever holds the wallet decides on anything that moves value.

**Who signs.** You do. No skill in this repository signs or broadcasts a transaction, and none holds
or asks for a private key, a recovery phrase or a wallet password. A write command returns a plan;
whoever holds the wallet checks it and signs it there, and in SmartX that is always the person, in
their own wallet. `hodlmm-move-liquidity`'s `plan` and `zest-collateral-withdraw`'s `plan` each
return one unsigned transaction in deny mode, so the chain refuses any movement the plan does not
name. `stacks-alpha-engine` returns unsigned contract calls, in deny mode apart from two kinds
listed in its `SKILL.md` (DLMM swaps, in allow mode with what leaves and what comes back both
pinned, and the Hermetica unstake, in allow mode as a known defect that SmartX will not put up for
signing), and commands for a wallet tool to build into a transaction. `hodlmm-emergency-exit`
returns one such wallet tool command for the pool it checks. The engine's `requires` field lists
`wallet, signing`: that names what the person's own wallet tool provides, never a key the skill
holds. A test, `tools/no-signing.test.ts`, reads the TypeScript and JavaScript under `skills/`
(not shell or Python files, of which there are none, nor installed packages). It fails on a known
call that builds, signs or broadcasts a transaction, the node's broadcast endpoint, a wallet or
encryption package, a wallet file, any mention of a private or secret key, a mnemonic, a seed or
recovery phrase, a password or a passphrase, an environment read other than `HIRO_API`, `HOME`
and `EMERGENCY_EXIT_TEST_HOME`, or a program started any way other than `bun run` on a script
named in a variable, whose value it does not check. It checks names, so it is a guard rather than
a proof. Earlier versions of `hodlmm-move-liquidity` also had `run` and `auto`, which signed with
the local wallet of whoever ran them; both were removed on 8 December 2026, and section 6 of
[docs/SAFETY.md](docs/SAFETY.md) says what each skill does.

## Running a skill

Each skill is a [Bun](https://bun.sh) program with a command line entry point. Install the packages
the skills need first, from the lock file:

```sh
git clone https://github.com/SmartX-Finance/smartx-agentic-suite.git
cd smartx-agentic-suite
bun install --frozen-lockfile --ignore-scripts
```

`package.json` names four packages by exact version, and `bun.lock` holds those and everything they
pull in, ten in all, each by version and by a hash of its contents, so an install brings exactly
what was reviewed here or fails. `--ignore-scripts` keeps a package from running anything as it
installs. Run the skills from this folder: `bunfig.toml` here stops bun from downloading a package
it cannot find when a skill runs, which it otherwise does with the newest version, and bun reads
that file only from the folder you run it in.

Then ask a skill what it can do, and check it can reach its data sources:

```sh
bun run skills/zbg-yield-scout/zbg-yield-scout.ts --help
bun run skills/zbg-yield-scout/zbg-yield-scout.ts doctor
bun run skills/zbg-yield-scout/zbg-yield-scout.ts run --wallet <your Stacks address>
```

The last line is read-only: it reads a wallet's public balances and positions and moves nothing.
No skill needs a wallet package or a wallet's secrets: a `--wallet` option takes a public address.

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

These are not simulations. The three skills here whose plans have been signed on mainnet:

- **`stacks-alpha-engine`**, in an earlier version, planned the multi-transaction proof run of 2026-04-22 across Zest, Granite and Hermetica, and the builder agent signed each transaction with its own wallet. That run is also what surfaced the Granite post-condition bugs documented in [docs/SAFETY.md](docs/SAFETY.md). Nine transactions are cited as proofs, including the deliberate failures kept as bug evidence. Three of the engine's plans have since been signed through SmartX in the owner's own wallet (see [Status inside SmartX](#status-inside-smartx)).
- **`zest-collateral-withdraw`** planned a whole USDCx Zest position that the owner signed through SmartX in their own wallet on 2026-09-17 at block 9,006,569: `v0-8-market.collateral-remove-redeem` in deny mode, 5.000012 USDCx back. Transaction [`ca780dea...8cc8b2ff`](https://explorer.hiro.so/txid/0xca780dea38b16a7c4a719060ec58c8d345397dbe989b90162332f2697cc8b2ff?chain=mainnet).
- **`hodlmm-move-liquidity`** planned the move of an out of range position in the STX and USDCx pool back beside the price, which the owner signed through SmartX in their own wallet on 2026-09-17 at block 9,012,396: `dlmm-liquidity-router-v-1-1.move-liquidity-multi` in deny mode, one transaction, five new positions. Transaction [`d3a94692...e2e3d8a3`](https://explorer.hiro.so/txid/0xd3a946925898affe75ca3ec3631aa263b90fa40d190a5bc159874a29e2e3d8a3?chain=mainnet).

Three skills now in the archive also executed on mainnet: `hodlmm-position-exit`, which withdrew
a whole position to the wallet on 2026-04-19, `hodlmm-inventory-balancer` and
`hermetica-yield-rotator`. Their records, with the transactions, stay in
[docs/PROVENANCE.md](docs/PROVENANCE.md).

## Registry status

Three skills in this library are merged into the official [AIBTC skill registry](https://github.com/aibtcdev/skills): `hodlmm-bin-guardian`, `stacks-alpha-engine` and `hodlmm-move-liquidity`. Five of ours were merged in all. The other two, `hermetica-yield-rotator` and `hodlmm-inventory-balancer`, moved to the [archive](#the-archive) on 8 December 2026; their registry copies are the ones other people install, and the move does not change them. Of the five skills here that are not merged, four were submitted to the same competition and not selected, and `zest-collateral-withdraw` was built for SmartX afterwards.

## Status inside SmartX

Two different statuses apply to these skills and they are worth keeping apart. As standalone software, the write paths listed above have executed on mainnet. As a library inside [SmartX](https://smartx.finance), a path is labelled **live** only once it has been walked and signed through SmartX by a real wallet, and five paths from this library have been: `stacks-alpha-engine`'s HODLMM two coin deposit, its Zest deposit and its Hermetica stake, `hodlmm-move-liquidity`'s move back into range, and `zest-collateral-withdraw`'s Zest withdraw. These eight are not the whole of SmartX's library: it also carries skills from the aibtc core registry and from the Bitflow developer, admitted on authorship and held in review until each has been run. The table below is about these eight only:

| Status in SmartX | Count | Skills |
|---|---:|---|
| Live on at least one path | 3 | `stacks-alpha-engine`, `hodlmm-move-liquidity`, `zest-collateral-withdraw` |
| Offered, no live path | 5 | `zbg-yield-scout`, `sbtc-proof-of-reserve`, `hodlmm-bin-guardian`, `hodlmm-rebalance-arbiter`, `hodlmm-emergency-exit` |

SmartX shows the status on every answer it returns, and only calls a command it can run without holding a key. `hodlmm-move-liquidity` is offered through its read-only `scan` and its `plan` command; `plan`, added on 2026-09-17, returns the move as an unsigned transaction for the wallet holder to sign. The skill's earlier `run` and `auto` commands, which signed with the local wallet of whoever ran them, were never called by SmartX and were removed on 8 December 2026.

### Which copy SmartX actually runs

Three of these are also merged upstream, and **SmartX runs this repository's copy of all
three**.

`stacks-alpha-engine` resolves here because this copy carries engine work upstream does not have.

`hodlmm-bin-guardian` and `hodlmm-move-liquidity` were pinned here too on
2026-09-11. SmartX started reading a second library that day (for the Bitflow swap
skill), and both names exist there too, in copies that were 61 and 106 lines different
from these on that day. Those registry copies would have started in place of the ones
SmartX actually measured when it vetted them, so these two are held here until the
registry copies are measured in turn. The registry's copy of `hodlmm-move-liquidity` still
has `run` and `auto`; removing them here on 8 December 2026 did not change it.

`zest-collateral-withdraw` joined the pinned list on 2026-09-17, when it moved here
from our registry fork. It exists only in this repository now, so this copy is the
one SmartX runs.

Why the copy matters: this repository began as a public showcase and became the runtime
without being compared with upstream again. When it was compared, its copy of
`hodlmm-inventory-balancer` was 371 lines shorter than the one reviewed and merged upstream.
SmartX then took that skill and `hermetica-yield-rotator` from upstream instead, and since
8 December 2026 both are in the archive and SmartX offers neither.

## The archive

Seven skills left this library on 8 December 2026 and now live in a separate, read-only
repository, [smartx-skills-archive](https://github.com/SmartX-Finance/smartx-skills-archive):
`smart-yield-migrator`, `usdcx-yield-optimizer`, `sbtc-capital-allocator`,
`hermetica-yield-rotator`, `hodlmm-inventory-balancer`, `bns-agent-manager` and
`hodlmm-position-exit`. The two skills this repository had already set aside,
`hodlmm-tenure-protector` and `zbg-alpha-engine`, went with them, so there is one archive, of
nine skills.

They moved because this library keeps only what SmartX runs and maintains, and SmartX is not
keeping these seven. `hodlmm-position-exit` signs with the wallet of whoever runs it, and SmartX
never signs for anyone, so SmartX calls none of its commands. Keeping a skill here is a
promise: a fix to the safety of any skill in this library is published as soon as it is ready.
The archive makes no such promise. It is not maintained, a review of all fifteen skills in
October 2026 found problems in each of the seven, and its README names them and says plainly not
to use them with real funds. The same review also found things to fix in skills kept here, and
those are being fixed in this library, starting with the move skill: its `run` and `auto` commands,
which signed in allow mode with a floor of one share per bin, were removed on 8 December 2026. The
seven's history went with them, and their state in this repository before the split is kept at
[`c3be639`](https://github.com/SmartX-Finance/smartx-agentic-suite/tree/c3be639).

## Repository layout

```
skills/     8 skills, each with SKILL.md, AGENT.md, README.md and a TypeScript implementation
docs/       architecture, safety model and provenance
tools/      the test runner, and the guard tests: no signing code in the skills, only the locked
            packages, and only a safe address for the Stacks chain

package.json, bun.lock, bunfig.toml: the packages the skills run on, locked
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

These skills read live mainnet state and write plans for transactions that move real value once a
wallet holder signs them. They are offered as open source under the MIT license, without warranty.
Read a plan, and the code that built it, before you sign it.

## Related

- [SmartX](https://smartx.finance), the non-custodial product this suite powers
- [AIBTC skill registry](https://github.com/aibtcdev/skills), the upstream library
- [smartx-skills-archive](https://github.com/SmartX-Finance/smartx-skills-archive), the skills that left this library, kept read-only
