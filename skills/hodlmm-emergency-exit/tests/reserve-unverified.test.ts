/**
 * A reserve that could not be verified never tells a person to exit.
 *
 * Run: bun test skills/hodlmm-emergency-exit/tests/reserve-unverified.test.ts
 *
 * Plain version: on 7 December 2026 the reserve check read an address the sBTC signers had emptied in October and
 * reported sBTC as unbacked, and this skill told a dlmm_1 holder to EXIT ("Reserve signal RED, sBTC peg unsafe"). A
 * reserve reading that could not be checked (DATA_UNAVAILABLE) was an exit too. Now only a reserve verified below its
 * backing is an exit. One that could not be verified is a warning not to add liquidity, and a position out of range
 * past its grace period is still an exit, on range grounds, said as such.
 *
 * The reserve answers are the ones read live on 7 December 2026 (the reserve check's fixture).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { keptUp, quiet, signersSince } from "../../sbtc-proof-of-reserve/tests/hiro-answers.ts";

// Before the import: the skill keeps a state file under HOME, and a test must never write the real one. One HOME for
// every test file of this skill, as the other files here explain.
process.env.HOME = process.env.EMERGENCY_EXIT_TEST_HOME ??= mkdtempSync(join(tmpdir(), "emergency-exit-test-"));
const STATE = join(process.env.HOME, ".hodlmm-emergency-exit-state.json");

const { evaluateExit } = await import("../hodlmm-emergency-exit.ts");
const por = await import("../../sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts");

const REC = await Bun.file(new URL("../../sbtc-proof-of-reserve/tests/fixtures/reserve-2026-12-07.json", import.meta.url).pathname).json();
const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const ACTIVE = 653;
const LIVE = "bc1psptt20t7g8u0sz629k4y27c8lqd3kh6zqds4937s2hxecl7d7afsrhteyx";

type Answer = { body: unknown } | { failed: string };

/**
 * The reserve check itself, run on recorded answers, with the address answer chosen per case. The address's history
 * is empty unless a case gives one: no payout in the window. Stacks kept up with every Bitcoin block, and the signers
 * took over at block 978,000.
 */
function audit(address: (a: string) => Answer, over: { signers?: Answer; supply?: Answer; tip?: Answer; txs?: Answer[] } = {}) {
  const reserveIo = {
    callRead: async (_contract: string, fn: string): Promise<Answer> =>
      fn === "get-current-signer-data" ? over.signers ?? { body: REC.signer_data } : over.supply ?? { body: REC.supply },
    addressInfo: async (a: string) => address(a),
    tipHeight: async (): Promise<Answer> => over.tip ?? { body: 979_170 },
    addressTxs: async (_a: string, after: string | null): Promise<Answer> => (after === null ? over.txs?.[0] : undefined) ?? quiet,
    stacksBurnBlocks: async (): Promise<Answer> => keptUp(over.tip && "body" in over.tip ? over.tip.body as number : 979_170),
    signerChanges: async (): Promise<Answer> => signersSince(over.signers ?? { body: REC.signer_data }, 978_000),
  };
  const noPeg = async () => por.pegReading({ failed: "not asked" }, { failed: "not asked" }, 0);
  return () => por.runAudit(80, { reserveIo, peg: noPeg, fees: async () => null, heights: async () => null });
}

const unreached = (a: string): Answer => ({ body: { address: a, chain_stats: { funded_txo_sum: 546, spent_txo_sum: 0 } } });

/**
 * 4 December 2026: two 51 BTC withdrawals paid out from the signers' address in Bitcoin block 978,794 against about
 * 2,480 sBTC; read `tip` blocks in. The recipient is a stand-in.
 */
const dec4 = (tip: number) => audit((a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 237_800_000_000, spent_txo_sum: 0 } } }), {
  supply: { body: { okay: true, result: "0x0701" + (248_000_000_000).toString(16).padStart(32, "0") } },
  tip: { body: tip },
  txs: [{ body: [{
    txid: "ab".repeat(32), status: { confirmed: true, block_height: 978_794 },
    vin: [{ prevout: { scriptpubkey_address: LIVE, value: 247_000_000_000 } }],
    vout: [{ scriptpubkey_address: LIVE, value: 236_800_000_000 }, { scriptpubkey_address: "bc1q-a-withdrawal-recipient", value: 10_200_000_000 }],
  }] }],
});
/**
 * The address received 2,480 BTC under its signers, and all of it was paid out in Bitcoin block 978,794. A stand-in
 * for a loss of more than half; the recipient is made up.
 */
const gone = (tip: number) => audit((a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 248_000_000_000, spent_txo_sum: 248_000_000_000 } } }), {
  supply: { body: { okay: true, result: "0x0701" + (248_000_000_000).toString(16).padStart(32, "0") } }, tip: { body: tip },
  txs: [{ body: [{
    txid: "cd".repeat(32), status: { confirmed: true, block_height: 978_794 },
    vin: [{ prevout: { scriptpubkey_address: LIVE, value: 248_000_000_000 } }],
    vout: [{ scriptpubkey_address: "bc1q-somewhere-else", value: 248_000_000_000 }],
  }] }],
});
const UNVERIFIED: [string, () => Promise<unknown>][] = [
  ["the signers' address holds dust, and the reserve has not reached it", audit(unreached)],
  ["mempool.space answers 503", audit(() => ({ failed: "HTTP 503" }))],
  ["mempool.space is throttled", audit(() => ({ failed: "throttled, HTTP 429" }))],
  ["mempool.space answers 404", audit(() => ({ failed: "HTTP 404" }))],
  ["the registry is throttled", audit(() => ({ body: REC.signers_address }), { signers: { failed: "throttled, HTTP 429" } })],
  ["the supply cannot be read", audit(() => ({ body: REC.signers_address }), { supply: { body: { okay: true, result: "0x0801" + "0".repeat(32) } } })],
  ["the audit's own error answer", async () => ({
    status: "error", score: null, risk_level: "unknown", hodlmm_signal: "DATA_UNAVAILABLE", reserve_ratio: null,
    breakdown: null, recommendation: "Could not verify the sBTC reserve: it timed out.", alert: true, error: "it timed out",
  })],
];

/** What the positions endpoint does: a 404 saying the wallet holds no bins, or bins at these ids. */
type Position = { none: true } | { bins: number[] };
const NONE: Position = { none: true };
const IN_RANGE: Position = { bins: [ACTIVE] };
const OUT: Position = { bins: [500] };

function stub(position: Position): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/positions/")) {
      return "none" in position
        ? Response.json({ detail: `Pool dlmm_1 not found or user ${WALLET} has no pool bins` }, { status: 404 })
        : Response.json({ bins: position.bins.map((bin_id) => ({ bin_id, userLiquidity: 100 })) });
    }
    if (url.includes("/api/app/v1/pools")) return Response.json({ data: [{ poolId: "dlmm_1", tvlUsd: 367777, volumeUsd1d: 1722441 }] });
    if (url.includes("/api/quotes/v1/bins/")) return Response.json({ active_bin_id: ACTIVE });
    if (url.includes("/v2/fees/transfer")) return Response.json(6);
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

async function exitFor(position: Position, reserve: () => Promise<unknown>, outSinceHoursAgo: number | null = null) {
  if (outSinceHoursAgo !== null) {
    writeFileSync(STATE, JSON.stringify({
      last_exit_at: null, last_exit_reason: null, last_exit_pool: null, total_exits: 0,
      out_of_range_since: { [`${WALLET}/dlmm_1`]: new Date(Date.now() - outSinceHoursAgo * 3_600_000).toISOString() },
    }));
  }
  const restore = stub(position);
  try { return await evaluateExit({ wallet: WALLET, poolId: "dlmm_1" }, { audit: reserve as never }); }
  finally { restore(); }
}

beforeEach(() => { rmSync(STATE, { force: true }); });

describe("the class: a reserve that could not be verified is never an exit on its own", () => {
  const positions: [string, Position, number | null, "EXIT" | "WARN"][] = [
    ["no position", NONE, null, "WARN"],
    ["in range", IN_RANGE, null, "WARN"],
    ["out of range for under the grace period", OUT, null, "WARN"],
    ["out of range for three hours, past the grace period", OUT, 3, "EXIT"],
  ];

  test("every unverified reading against every position: an exit only for a position out of range past its grace, and then on range grounds", async () => {
    const wrong: string[] = [];
    for (const [rName, reserve] of UNVERIFIED) for (const [pName, position, since, want] of positions) {
      rmSync(STATE, { force: true });
      const r = await exitFor(position, reserve, since);
      const tag = `${rName}, ${pName}`;
      const said = `${r.action} | ${r.data.exit_reason ?? ""}`;
      if (r.data.reserve_audit?.hodlmm_signal !== "DATA_UNAVAILABLE") wrong.push(`${tag}: reserve ${r.data.reserve_audit?.hodlmm_signal}`);
      if (r.decision !== want) wrong.push(`${tag}: ${r.decision}, want ${want} ("${said}")`);
      if (/peg unsafe|unbacked|0\.00%|covers only/i.test(said) && !/not a finding that sBTC is unbacked/i.test(said)) wrong.push(`${tag}: "${said}"`);
      if (!/could not be verified/i.test(r.data.exit_reason ?? "")) wrong.push(`${tag}: the reason does not say the reserve could not be verified ("${said}")`);
      if (want === "EXIT" && !/past|grace/i.test(r.data.exit_reason ?? "")) wrong.push(`${tag}: an exit not said to be on range grounds ("${said}")`);
      if (want === "WARN" && !/do not add liquidity/i.test(said)) wrong.push(`${tag}: does not say to hold off adding liquidity ("${said}")`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the reserve sentence, with and without the check's reason", () => {
  const TAIL = " This is not a finding that sBTC is unbacked, and not a reason to exit. Do not add liquidity until it reads.";
  const unverified = (error?: string) => async () => ({
    status: "error", score: null, risk_level: "unknown", hodlmm_signal: "DATA_UNAVAILABLE", reserve_ratio: null, breakdown: null,
    recommendation: "Could not verify the sBTC reserve. This is not a finding that sBTC is unbacked, and nothing here says to exit.",
    alert: true, ...(error === undefined ? {} : { error }),
  });

  test("a reason is said in brackets; none is said as none, and the check's whole answer is never put in the bracket", async () => {
    const said = async (error?: string) => (await exitFor(NONE, unverified(error))).data.exit_reason;
    for (const reason of ["it timed out", " it timed out "]) {
      expect(await said(reason)).toBe(`No HODLMM position found. The sBTC reserve could not be verified (it timed out).${TAIL}`);
    }
    for (const none of [undefined, "", "  "]) {
      expect(await said(none)).toBe(`No HODLMM position found. The sBTC reserve could not be verified, and the check gave no reason.${TAIL}`);
    }
  });
});

describe("what a dlmm_1 holder is told on the answers read on 7 December", () => {
  test("a holder in range is told the position is safe, never to exit: sBTC was fully backed", async () => {
    const r = await exitFor(IN_RANGE, audit((a) => (a === LIVE ? { body: REC.signers_address } : { failed: "HTTP 400" })));
    expect(r.data.reserve_audit?.hodlmm_signal).toBe("GREEN");
    expect(r.decision).toBe("HOLD");
    expect(r.action).toContain("Position safe");
  });

  test("a reserve verified below its backing is still an exit, and says it was verified", async () => {
    const short = (a: string): Answer => ({ body: { address: a, chain_stats: { funded_txo_sum: Math.round(113193859713 * 0.9), spent_txo_sum: 0 } } });
    const r = await exitFor(IN_RANGE, audit(short));
    expect(r.data.reserve_audit?.hodlmm_signal).toBe("RED");
    expect(r.decision).toBe("EXIT");
    expect(r.data.exit_reason).toMatch(/verified below its backing/);
    expect(r.data.exit_reason).not.toMatch(/could not be verified/);
  });
});

describe("a withdrawal settling is never an exit; a gap that outlasts the window still is", () => {
  // Just under full backing, with and without a payout to explain it. The supply is the recorded one.
  const justUnder = (a: string): Answer => ({ body: { address: a, chain_stats: { funded_txo_sum: Math.round(113193859713 * 0.997), spent_txo_sum: 0 } } });
  const YELLOWS: [string, () => Promise<unknown>, RegExp][] = [
    ["the 4 December case, read before the burn", dec4(978_796), /which is what a withdrawal still settling looks like\. It cannot yet be told apart from a loss\./],
    ["99.7% held with no payout to explain it", audit(justUnder), /just under full backing/],
    ["everything paid out two blocks ago", gone(978_796), /the signers moving the reserve to a new address, looks like\. It cannot yet be told apart from a loss\./],
  ];
  const positions: [string, Position, number | null, "EXIT" | "WARN"][] = [
    ["no position", NONE, null, "WARN"],
    ["in range", IN_RANGE, null, "WARN"],
    ["out of range under the grace period", OUT, null, "WARN"],
    ["out of range for three hours, past the grace period", OUT, 3, "EXIT"],
  ];

  test("every YELLOW reading against every position: a warning not to add liquidity, never an exit on reserve grounds, and never holding back an exit on range grounds", async () => {
    const wrong: string[] = [];
    for (const [rName, reserve, says] of YELLOWS) for (const [pName, position, since, want] of positions) {
      rmSync(STATE, { force: true });
      const r = await exitFor(position, reserve, since);
      const tag = `${rName}, ${pName}`;
      const said = `${r.action} | ${r.data.exit_reason ?? ""}`;
      if (r.data.reserve_audit?.hodlmm_signal !== "YELLOW") wrong.push(`${tag}: reserve ${r.data.reserve_audit?.hodlmm_signal}`);
      if (r.decision !== want) wrong.push(`${tag}: ${r.decision}, want ${want} ("${said}")`);
      if (/verified below|covers only|exit hodlmm|hold position|not a reason to exit/i.test(said) || /not a finding that sBTC is short|explains? the gap|A withdrawal is settling/.test(said)) wrong.push(`${tag}: "${said}"`);
      if (!/YELLOW alone is not an exit\./.test(said)) wrong.push(`${tag}: the YELLOW rule is not said ("${said}")`);
      // The rule comes before the reserve check's own words, which can run long.
      if (!/\)\. YELLOW alone is not an exit\. Do not add liquidity while it reads YELLOW\. The reserve check says: /.test(said)) wrong.push(`${tag}: the YELLOW rule does not come first ("${said}")`);
      if (!says.test(said)) wrong.push(`${tag}: the reading is not said ("${said}")`);
      if (!/do not add liquidity/i.test(said)) wrong.push(`${tag}: does not say to hold off adding liquidity ("${said}")`);
      if (want === "EXIT" && !/grace/i.test(r.data.exit_reason ?? "")) wrong.push(`${tag}: an exit not said to be on range grounds ("${said}")`);
    }
    expect(wrong).toEqual([]);
  });

  test("the same gap once the payout is older than the window is RED, and an exit that says it was verified", async () => {
    const r = await exitFor(IN_RANGE, dec4(978_794 + por.RESERVE_SETTLING_BLOCKS));
    expect(r.data.reserve_audit?.hodlmm_signal).toBe("RED");
    expect(r.decision).toBe("EXIT");
    expect(r.data.exit_reason).toMatch(/verified below its backing/);
  });

  test("a reserve missing from its address, against every position: a warning that says what the check cannot tell, never an exit on it, and never holding back an exit on range grounds", async () => {
    // October 2026: the signers moved a full reserve to a new kind of address, and this skill told holders to exit.
    const says = "Reserve signal RED: the sBTC reserve is missing from the signers' address (reserve_ratio: 0, score: 0). It is gone, or kept at a kind of address the check does not know. "
      + "The check cannot tell which, so this alone is not an exit. Do not add liquidity, and look for word from sBTC on where its reserve is before you decide to withdraw.";
    for (const [pName, position, since, want] of positions) {
      rmSync(STATE, { force: true });
      const r = await exitFor(position, gone(978_794 + por.RESERVE_SETTLING_BLOCKS), since);
      expect([pName, r.data.reserve_audit?.hodlmm_signal, r.decision]).toEqual([pName, "RED", want]);
      // The reserve heads a warning about it, and the range heads an exit made on range grounds.
      if (want === "WARN") expect(r.data.exit_reason).toMatch(new RegExp(`^${says.replace(/[.()]/g, "\\$&")} (?:No HODLMM position found\\.|Bins in range\\.|Bins out of range for 0\\.0h \\(grace: 2h\\)\\. Monitoring\\.)$`));
      // Beside an exit the range has already decided, nothing tells the person to wait before withdrawing.
      else expect(r.data.exit_reason).toBe("Bins out of range for 3.0h (>2h grace). Active bin: 653, your bins: [500]. Reserve signal RED: the sBTC reserve is missing from the signers' address (reserve_ratio: 0, score: 0). "
        + "It is gone, or kept at a kind of address the check does not know. The check cannot tell which. This exit is for the range, not the reserve. Do not add liquidity.");
      if (want === "WARN") expect([r.action === `WARN: ${r.data.exit_reason}`, r.data.confirm_required, r.data.mcp_commands]).toEqual([true, false, []]);
      else expect(r.data.exit_reason).toMatch(/^Bins out of range for 3\.0h/);
    }
  });
});

describe("an exit that could not be evaluated is never an EXIT", () => {
  test("a wallet that is not a Stacks address: status error, decision ERROR, and nothing in it reads as an exit", async () => {
    const r = await evaluateExit({ wallet: "not-a-wallet", poolId: "dlmm_1" }, { audit: (async () => { throw new Error("not asked"); }) as never });
    expect(r.status).toBe("error");
    expect(r.decision).toBe("ERROR");
    expect(r.action).not.toMatch(/\bEXIT\b/);
    expect(r.action).toMatch(/^ERROR, INVALID_ADDRESS: /);
    expect(r.data.confirm_required).toBe(false);
    expect(r.data.mcp_commands).toEqual([]);
  });
});
