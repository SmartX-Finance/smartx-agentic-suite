/**
 * Hiro's two answers the reserve check asks for only below full backing, built for tests: the Bitcoin blocks Stacks
 * made blocks in, and the changes of sBTC's signers. The other skills that carry the reserve block use this too.
 */
import { parseSignerSet, RESERVE_SIGNERS, type ReserveAnswer, type SignerSet } from "../sbtc-proof-of-reserve.ts";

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

/** Hiro's list when the signers the registry answer names took over at `height`; empty when it names none. */
export function signersSince(registry: ReserveAnswer, height: number) {
  const set = parseSignerSet(registry);
  return { body: { results: "why" in set ? [] : [signerChange(set, height)] } };
}
