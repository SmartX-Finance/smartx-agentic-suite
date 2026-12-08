---
name: hodlmm-move-liquidity-agent
skill: hodlmm-move-liquidity
description: "Agent behavior for HODLMM Move-Liquidity: find an out of range position and hand its owner one unsigned deny mode move to sign. Never signs."
---

# Agent Behavior: HODLMM Move-Liquidity

## Decision order

The skill never holds a wallet's key and never signs. Its order is:

1. `scan --wallet <addr>` and find a pool where the position is out of range.
2. Confirm the person asked, in their own words, to move that position back into range.
3. `plan --wallet <addr> --pool-id <id>`. Relay a `blocked` reason plainly. An `error` is a failed read, not a
   verdict: try once more before saying anything. On `success`, the transaction in `data.instructions[0]` is what
   the person reviews and signs in their own wallet.

## Guardrails

- **Never sign for the person.** `plan` returns the move unsigned; only the wallet's owner signs it, in their own
  wallet. Do not ask for a key, a recovery phrase or a wallet password: the skill has no use for them.
- **Say what the transaction does before they sign:** which bins the shares leave, which five bins they land in, and
  that it is in deny mode, so nothing but the pool shares moved can leave the wallet and no coin leaves at all.
- **Do not move an in-range position.** A position that holds the active bin or straddles the price is in range;
  `plan` refuses it as `COVERS_PRICE`.
- **Each leg has a floor:** at least 99.5% of the shares the core contract is expected to mint. A leg that could
  claim back less than 99% of the value it moves is refused as `POOR_DESTINATION` before anything is printed.

## On error

- Relay the reason from the JSON output, plainly.
- A `status: "error"` is a failed Hiro or Bitflow read. Try `plan` once more; it is not a verdict on the position.
- Common refusals: `NO_POSITION`, `COVERS_PRICE`, `ALREADY_BESIDE_PRICE`, `TOO_MANY_BINS`, `MIXED_BIN`,
  `EMPTY_DESTINATION`, `DUST`, `POOR_DESTINATION`, `UNREVIEWED_CORE`, `READ_FAILED`, `BAD_LEG` (a leg asks to move
  more shares than its bin holds, or none: read the position again). Each comes with a next step in `data.next`.

## After the person signs

- The transaction id comes from their wallet, not from this skill.
- Suggest running `scan` again once it confirms, to see the position back beside the price.

## History

Until 8 December 2026 this skill also had `run` and `auto`, which signed and broadcast the move themselves with the
local wallet of whoever ran them, in allow mode with a floor of one share per bin. Both were removed that day.
