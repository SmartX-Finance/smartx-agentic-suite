/**
 * The answers the reserve check asks for only below full backing, built for tests: the Bitcoin blocks Stacks made blocks
 * in and the changes of sBTC's signers, as Hiro gives them, and a history with no payout in the window, or with more
 * payments in it than are read, as mempool.space gives it. The other skills that carry the reserve block use this too.
 */
import { parseSignerSet, RESERVE_CHANGES_PAGE, RESERVE_SIGNERS, type ReserveAnswer, type SignerSet } from "../sbtc-proof-of-reserve.ts";

const hex8 = (n: number) => n.toString(16).padStart(8, "0");

/** Hiro's list for these Bitcoin blocks, given newest first. */
export const stacksBlocks = (heights: number[]) => ({ body: { results: heights.map((h) => ({ burn_block_height: h })) } });

/** Stacks keeping up with every Bitcoin block to `tip`. */
export const keptUp = (tip: number) => stacksBlocks(Array.from({ length: 30 }, (_, i) => tip - i));

/** One successful change of sBTC's signers to `set`, mined in Bitcoin block `height`. */
export function signerChange(set: SignerSet, height: number, over: Record<string, unknown> = {}) {
  const keys = "0x0b" + hex8(set.keys.length) + set.keys.map((k) => "02" + hex8(k.length / 2) + k).join("");
  return {
    tx: {
      tx_status: "success", canonical: true, burn_block_height: height, tx_type: "contract_call",
      contract_call: {
        contract_id: RESERVE_SIGNERS, function_name: "rotate-keys-wrapper",
        // The new keys, the aggregate key, how many must sign: the first three arguments.
        function_args: [{ hex: keys }, { hex: "0x02" + hex8(1) + "00" }, { hex: "0x01" + set.threshold.toString(16).padStart(32, "0") }],
      },
      ...over,
    },
  };
}

/** Hiro's page of these transactions to the signers' contract, newest first, from after the `skip` newest. */
export const changesPage = (rows: unknown[], skip = 0) =>
  ({ body: { limit: RESERVE_CHANGES_PAGE, offset: skip, total: rows.length, results: rows.slice(skip, skip + RESERVE_CHANGES_PAGE) } });

/** Hiro's list when the signers the registry answer names took over at `height`; empty when it names none. */
export function signersSince(registry: ReserveAnswer, height: number) {
  const set = parseSignerSet(registry);
  return changesPage("why" in set ? [] : [signerChange(set, height)]);
}

/** A deposit to the signers' address, long before any window: what an address with no recent payout still lists. */
export const longAgo = {
  txid: "f".repeat(64), status: { confirmed: true, block_height: 900_000 },
  vin: [{ prevout: { scriptpubkey_address: "bc1q-a-depositor", value: 100_000 } }],
  vout: [{ scriptpubkey_address: "bc1p-the-signers", value: 90_000 }],
};
/** The history of an address that paid nothing out lately. */
export const quiet: ReserveAnswer = { body: [longAgo] };

/** The history of an address sent small payments in block `tip` without end: every page is full of them. */
export const flooded = (tip: number) => (after: string | null): ReserveAnswer => ({
  body: Array.from({ length: 25 }, (_, i) => ({
    ...longAgo, txid: `${after ?? ""}${i}`.padStart(64, "0").slice(-64), status: { confirmed: true, block_height: tip },
  })),
});
