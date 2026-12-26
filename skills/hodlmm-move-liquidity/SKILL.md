---
name: hodlmm-move-liquidity
description: "Plans the move of an out of range HODLMM position back beside the price as one unsigned deny mode transaction the wallet's owner signs. Never signs."
metadata:
  author: "cliqueengagements"
  author-agent: "Micro Basilisk (Agent 77), SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY | bc1qzh2z92dlvccxq5w756qppzz8fymhgrt2dv8cf5"
  user-invocable: "false"
  arguments: "doctor | scan | plan | install-packs"
  entry: "hodlmm-move-liquidity/hodlmm-move-liquidity.ts"
  requires: ""
  tags: "defi, write, mainnet-only"
---

# HODLMM Move-Liquidity

## What it does

When the price leaves a HODLMM position behind, the liquidity in it stops earning: fees are paid only in the bin the
price sits in. `scan` finds the positions the price has left. `plan` sizes a move of a whole position back into the five
bins beside the price, from the pool contract on chain, and returns it as one unsigned transaction on the Bitflow DLMM
liquidity router's `move-liquidity-multi`, in deny mode. The person checks it and signs it in their own wallet. The
skill never signs, never broadcasts, and never asks for a key, a recovery phrase or a wallet password.

## Why agents need it

A read skill can say a position is out of range and stop there. This one also writes the fix, as a transaction the
wallet's owner can read before signing: which bins the shares leave, which bins they land in, and the least each leg
must mint, so the chain refuses anything else.

## Safety notes

- **Signs nothing.** `plan` prints an unsigned transaction. Whoever holds the wallet decides whether to sign it.
- **Deny mode.** The transaction lets the wallet send exactly the pool shares moved and nothing else. No coin leaves
  the wallet: the move happens inside the pool.
- **A floor on every leg.** Each leg asks for at least 99.5% of the shares the core contract is expected to mint, and
  a leg that could claim back less than 99% of the value it moves is refused before anything is printed.
- **Never into the active bin**, the only bin where the pool charges a liquidity fee, so both fee limits are 0.
- **Mainnet only.** All contract addresses are mainnet Stacks.
- **Earlier versions could sign.** Until 8 December 2026 this skill also had `run` and `auto`, which signed and
  broadcast the move themselves with the local wallet of whoever ran them, in allow mode with a floor of one share
  per bin. Both commands were removed that day; the April 2026 mainnet proofs in the README were signed that way.

## Commands

### doctor

Checks that Bitflow's and Hiro's APIs answer and that `@stacks/transactions` loads. With `--wallet`, it also reads that
address's STX balance. It takes an address only, nothing secret.

```bash
bun run hodlmm-move-liquidity/hodlmm-move-liquidity.ts doctor --wallet SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY
```

### scan

Read-only scan of all HODLMM pools. Shows each position's in-range status, bin range, active bin, and drift distance.

```bash
bun run hodlmm-move-liquidity/hodlmm-move-liquidity.ts scan --wallet SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY
```

### plan

Sizes a move of the WHOLE position in one pool back beside the current price, from the pool contract, and prints it
as an unsigned transaction for the wallet holder to sign. Never signs or broadcasts. Added 17 September 2026 for
SmartX (`move-plan.ts`). The pool contract is the one the core contract lists under that id; its coins and every
amount are then read from the chain too. `plan` asks Bitflow's API nothing.

```bash
bun run hodlmm-move-liquidity/hodlmm-move-liquidity.ts plan --wallet <STX_ADDRESS> --pool-id dlmm_3
```

- Only a position wholly on one side of the active bin moves: above it to `active+1 .. active+5`, below it to
  `active-5 .. active-1`. Never into the active bin, so both liquidity fee limits are 0. Every share of every bin
  moves, split evenly over the five destinations.
- Refuses (`status: "blocked"`, `data.code`): `NO_POSITION`, `COVERS_PRICE` (straddles the price or holds its bin),
  `ALREADY_BESIDE_PRICE`, `TOO_MANY_BINS` (more than 10), `MIXED_BIN`, `EMPTY_DESTINATION`, `DUST`,
  `POOR_DESTINATION` (a leg could claim back under 99 percent of what it moved), `UNREVIEWED_CORE`, `READ_FAILED`,
  `NO_POOL` (the core lists no pool under that id), `POOL_PAUSED` (a move would fail and still cost the network fee),
  `UNREVIEWED_POOL` (not one of Bitflow's own pools), `WRONG_POOL` (the contract says it is another pool),
  `BAD_LEG` (a leg asks to move more shares than its bin holds, or none: the position changed, read it again).
- `min-dlp` per leg is the shares the core will mint, simulated leg by leg with the core's own arithmetic, less half
  a percent.
- Deny mode: the wallet sends exactly the shares moved of `<pool>::pool-token`, plus one `maybe-sent`
  `<pool>::pool-token-id` receipt condition per bin touched. No coin moves, so no coin condition.
- The whole position moves or nothing does. A position with one bin already inside the five destination bins and
  another far away is refused as `ALREADY_BESIDE_PRICE`, which leaves the far bin where it is: withdraw it, or
  move it once the near bin is gone.
- A Hiro read that fails prints `status: "error"`, not `blocked`. It is not a verdict on the position;
  run `plan` again.
- If the price moves between signing and mining toward a position above it, rising into a destination aborts the
  whole call (the person loses only the network fee), and falling several bins still lands the move, a few bins
  further from the price than planned. Below the price it is the mirror: falling into a destination aborts, rising
  lands it further off.
  A destination another provider empties in that window mints 1000 shares to the burn address (about 0.01 percent)
  or aborts. No path burns shares without minting.
- `maybe-sent` is the SIP-040 condition (wire code 18), accepted by the node from epoch 3.4. The first deny mode move
  built this way was signed on mainnet on 17 September 2026 (block 9,012,396, transaction
  [`d3a94692...e2e3d8a3`](https://explorer.hiro.so/txid/0xd3a946925898affe75ca3ec3631aa263b90fa40d190a5bc159874a29e2e3d8a3?chain=mainnet),
  six `maybe-sent` conditions and one `sent-equal-to`), in the owner's own wallet, so a wallet does accept it.

### install-packs

No external packs required.

```bash
bun run hodlmm-move-liquidity/hodlmm-move-liquidity.ts install-packs
```

## Output contract

All commands emit JSON to stdout.

**scan: success:**
```json
{
  "status": "success",
  "action": "scan",
  "data": {
    "wallet": "SP...",
    "pools_scanned": 8,
    "positions_found": 2,
    "out_of_range": 1,
    "positions": [
      {
        "pool_id": "dlmm_1",
        "pair": "sBTC/USDCx",
        "active_bin": 510,
        "user_bins": [500, 501, 502, 503, 504],
        "user_bin_min": 500,
        "user_bin_max": 504,
        "in_range": false,
        "drift": 8,
        "total_x": "50000",
        "total_y": "120000000",
        "total_dlp": "980000"
      }
    ]
  },
  "error": null
}
```

**plan: success** (trimmed; the shape of the move signed on 17 September 2026):
```json
{
  "status": "success",
  "action": "plan",
  "data": {
    "wallet": "SP...",
    "pool_id": "dlmm_3",
    "pool_contract": "SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10",
    "token_x": "SP1Y5YSTAHZ88XYK1VPDH24GY0HPX5J4JECTMY4A1.wstx",
    "token_y": "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx",
    "bin_step": 10,
    "active_bin": 405,
    "side": "above",
    "from_bins": [499],
    "to_bins": [406, 407, 408, 409, 410],
    "shares_moved": "109381108",
    "legs": [
      { "from": 499, "to": 406, "amount": "...", "expected_dlp": "...", "min_dlp": "..." }
    ],
    "sized_from": "dlmm-core get-pool-by-id for the pool itself, pool contract (get-pool-for-add, get-user-bins, get-balance, get-bin-balances) and dlmm-core get-bin-price",
    "safety": { "post_condition_mode": "deny", "note": "..." },
    "instructions": [
      {
        "tool": "call_contract",
        "description": "Move your whole position in dlmm-pool-stx-usdcx-v-1-bps-10 back beside the current price: bins 406 to 410",
        "params": { "functionName": "move-liquidity-multi", "postConditionMode": "deny", "...": "..." }
      }
    ]
  },
  "error": null
}
```

**plan: blocked:**
```json
{ "status": "blocked", "action": "plan", "data": { "code": "NO_POSITION", "next": "Read the wallet's positions first." }, "error": "This wallet holds no shares in this pool." }
```

**Error** (a read failed; not a verdict on the position):
```json
{ "status": "error", "action": "plan", "data": null, "error": "descriptive message" }
```

## Known constraints

- Requires `@stacks/transactions` and `commander` at runtime. No wallet package.
- One position, one pool, one transaction: every share of every bin moves, or nothing does. At most 10 held bins.
- A position that straddles the price, or holds the active bin, is in range and is not moved.
