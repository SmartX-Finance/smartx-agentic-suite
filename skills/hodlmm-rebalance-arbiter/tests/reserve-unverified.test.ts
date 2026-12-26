/**
 * The arbiter reads the sBTC reserve where it is, and a reserve it could not verify is never called a broken peg.
 *
 * Run: bun test skills/hodlmm-rebalance-arbiter/tests/reserve-unverified.test.ts
 *
 * Plain version: the arbiter read the bitcoin at the address the sBTC registry's aggregate key implies, which the
 * signers emptied on 20 October 2026 when they moved the reserve to a script-path address built from the registry's
 * signer set, and took sBTC's supply from Hiro's token metadata when the contract's answer did not start the way it
 * expected (it never did: the answer is wrapped in "ok"). The metadata figure was stale, 2,481.83 sBTC against
 * 1,131.94 on chain. Now it reads the signers' current address and the contract's own supply, and a reading it cannot
 * verify is said as exactly that.
 *
 * The answers are the ones read live on 7 December 2026 (the reserve check's fixture).
 */
import { describe, expect, test } from "bun:test";
import { flooded, keptUp, quiet, signersSince } from "../../sbtc-proof-of-reserve/tests/hiro-answers.ts";

const arbiter = await import("../hodlmm-rebalance-arbiter.ts");
const REC = await Bun.file(new URL("../../sbtc-proof-of-reserve/tests/fixtures/reserve-2026-12-07.json", import.meta.url).pathname).json();
const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const LIVE = "bc1psptt20t7g8u0sz629k4y27c8lqd3kh6zqds4937s2hxecl7d7afsrhteyx";
const ACTIVE = 172;

type Answer = { body: unknown } | { failed: string };
/**
 * Recorded reads. The address's history is empty unless a case gives one: no payout in the window. Stacks kept up with
 * every Bitcoin block, and the signers took over at block 978,000.
 */
const io = (address: (a: string) => Answer, over: { signers?: Answer; supply?: Answer; tip?: Answer; txs?: Answer } = {}) => ({
  callRead: async (_c: string, fn: string): Promise<Answer> =>
    fn === "get-current-signer-data" ? over.signers ?? { body: REC.signer_data } : over.supply ?? { body: REC.supply },
  addressInfo: async (a: string) => address(a),
  tipHeight: async (): Promise<Answer> => over.tip ?? { body: 979_170 },
  addressTxs: async (_a: string, after: string | null): Promise<Answer> => (after === null ? over.txs : undefined) ?? quiet,
  stacksBurnBlocks: async (): Promise<Answer> => keptUp(over.tip && "body" in over.tip ? over.tip.body as number : 979_170),
  signerChanges: async (): Promise<Answer> => signersSince(over.signers ?? { body: REC.signer_data }, 978_000),
});

/**
 * 4 December 2026: two 51 BTC withdrawals paid out from the signers' address in Bitcoin block 978,794 against about
 * 2,480 sBTC; read at `tip`. The recipient is a stand-in.
 */
const dec4 = (tip: number) => io((a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 237_800_000_000, spent_txo_sum: 0 } } }), {
  supply: { body: { okay: true, result: "0x0701" + (248_000_000_000).toString(16).padStart(32, "0") } },
  tip: { body: tip },
  txs: { body: [{
    txid: "ab".repeat(32), status: { confirmed: true, block_height: 978_794 },
    vin: [{ prevout: { scriptpubkey_address: LIVE, value: 247_000_000_000 } }],
    vout: [{ scriptpubkey_address: LIVE, value: 236_800_000_000 }, { scriptpubkey_address: "bc1q-a-withdrawal-recipient", value: 10_200_000_000 }],
  }] },
});
/**
 * The address received 2,480 BTC under its signers, and all of it was paid out in Bitcoin block 978,794. A stand-in
 * for a loss of more than half; the recipient is made up.
 */
const gone = (tip: number) => io((a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 248_000_000_000, spent_txo_sum: 248_000_000_000 } } }), {
  supply: { body: { okay: true, result: "0x0701" + (248_000_000_000).toString(16).padStart(32, "0") } }, tip: { body: tip },
  txs: { body: [{
    txid: "cd".repeat(32), status: { confirmed: true, block_height: 978_794 },
    vin: [{ prevout: { scriptpubkey_address: LIVE, value: 248_000_000_000 } }],
    vout: [{ scriptpubkey_address: "bc1q-somewhere-else", value: 248_000_000_000 }],
  }] },
});
const holding = (ratio: number) => (a: string): Answer => ({ body: { address: a, chain_stats: { funded_txo_sum: Math.round(113193859713 * ratio), spent_txo_sum: 0 } } });
const today = (a: string): Answer => (a === LIVE ? { body: REC.signers_address } : { failed: "HTTP 400" });

/** dlmm_1 busy, the wallet's bins well below the active bin: a rebalance is needed on every pool figure. */
function stubPool(extra: (url: string) => Response | null = () => null): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const answered = extra(url);
    if (answered) return answered;
    if (url.includes("/positions/")) return Response.json({ bins: [100, 101].map((bin_id) => ({ bin_id, userLiquidity: 100 })) });
    if (url.includes("/api/quotes/v1/pools")) return Response.json({ pools: [{ pool_id: "dlmm_1", token_x: "X", token_y: "Y", bin_step: 10 }] });
    if (url.includes("/api/app/v1/pools")) {
      return Response.json({ data: [{
        poolId: "dlmm_1", tvlUsd: 367777, volumeUsd1d: 1722441, apr24h: 166.19, binStep: 10,
        tokens: { tokenX: { contract: "X", priceUsd: 48547, decimals: 8, symbol: "sBTC" }, tokenY: { contract: "Y", priceUsd: 1, decimals: 6, symbol: "USDCx" } },
      }] });
    }
    if (url.includes("/api/quotes/v1/bins/")) return Response.json({ active_bin_id: ACTIVE, bins: [{ bin_id: ACTIVE, price: "48547000000" }] });
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

async function verdictWith(reserveIo: ReturnType<typeof io>) {
  const reserve = arbiter.reserveSignalFrom(await arbiter.readReserve(reserveIo));
  const restore = stubPool();
  try { return { reserve, r: await arbiter.evaluateArbiter(WALLET, "dlmm_1", { reserve: async () => reserve }) }; }
  finally { restore(); }
}

describe("the arbiter's reserve on the answers read on 7 December", () => {
  test("the signers' current address, sBTC fully backed, and a needed rebalance goes ahead", async () => {
    const { reserve, r } = await verdictWith(io(today));
    expect(reserve.color).toBe("GREEN");
    expect(reserve.signer_address).toBe(LIVE);
    expect(reserve.btc_reserve).toBe(1131.9390533);
    expect(reserve.sbtc_circulating).toBe(1131.93859713);
    expect(r.decision).toBe("REBALANCE");
  });
});

describe("the arbiter's words for full backing", () => {
  test("'fully backed' only at 100% or more; between 99.9% and 100% it says 'backed within 0.1%'", async () => {
    const just = arbiter.reserveSignalFrom(await arbiter.readReserve(io(holding(0.9995))));
    expect(just.color).toBe("GREEN");
    expect(just.recommendation).toMatch(/^sBTC backed within 0\.1%: /);
    expect(just.recommendation).not.toMatch(/fully backed/);
    expect(arbiter.reserveSignalFrom(await arbiter.readReserve(io(holding(1)))).recommendation).toMatch(/^sBTC fully backed: /);
  });
});

describe("the arbiter's own reads", () => {
  test("ask the registry's signer set, the token's supply and the derived address, never the aggregate key or Hiro's token metadata", async () => {
    const urls: string[] = [];
    const restore = stubPool((url) => {
      if (!/hiro|mempool/.test(url)) return null;
      urls.push(url);
      if (url.endsWith("/sbtc-registry/get-current-signer-data")) return Response.json(REC.signer_data);
      if (url.endsWith("/sbtc-token/get-total-supply")) return Response.json(REC.supply);
      if (url.endsWith(`/address/${LIVE}`)) return Response.json(REC.signers_address);
      if (url.includes("/metadata/")) return Response.json({ total_supply: REC.stale_metadata_total_supply });
      return new Response("not here", { status: 404 });
    });
    try {
      const r = await arbiter.evaluateArbiter(WALLET, "dlmm_1");
      expect(r.signals.sbtc_reserve.color).toBe("GREEN");
      expect(r.signals.sbtc_reserve.signer_address).toBe(LIVE);
      expect(r.decision).toBe("REBALANCE");
    } finally {
      restore();
    }
    expect(urls.sort()).toEqual([
      "https://api.mainnet.hiro.so/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-registry/get-current-signer-data",
      "https://api.mainnet.hiro.so/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-token/get-total-supply",
      `https://mempool.space/api/address/${LIVE}`,
    ]);
  });
});

describe("the arbiter's own reads below full backing", () => {
  test("also ask the chain tip and the signers' recent history, and the 4 December payout reads as settling", async () => {
    const urls: string[] = [];
    const page = [{
      txid: "ab".repeat(32), status: { confirmed: true, block_height: 978_794 },
      vin: [{ prevout: { scriptpubkey_address: LIVE, value: 247_000_000_000 } }],
      vout: [{ scriptpubkey_address: LIVE, value: 236_800_000_000 }, { scriptpubkey_address: "bc1q-a-withdrawal-recipient", value: 10_200_000_000 }],
    }];
    const restore = stubPool((url) => {
      if (!/hiro|mempool/.test(url)) return null;
      urls.push(url);
      if (url.endsWith("/sbtc-registry/get-current-signer-data")) return Response.json(REC.signer_data);
      if (url.endsWith("/sbtc-token/get-total-supply")) return Response.json({ okay: true, result: "0x0701" + (248_000_000_000).toString(16).padStart(32, "0") });
      if (url.endsWith(`/address/${LIVE}`)) return Response.json({ address: LIVE, chain_stats: { funded_txo_sum: 237_800_000_000, spent_txo_sum: 0 } });
      if (url.endsWith("/blocks/tip/height")) return Response.json(978_796);
      if (url.endsWith("/extended/v2/burn-blocks?limit=30")) return Response.json(keptUp(978_796).body);
      if (url.endsWith(`/address/${LIVE}/txs/chain`)) return Response.json(page);
      if (url.endsWith(`/address/${LIVE}/txs/chain/${page[0].txid}`)) return Response.json([]);
      return new Response("not here", { status: 404 });
    });
    try {
      const r = await arbiter.evaluateArbiter(WALLET, "dlmm_1");
      expect(r.signals.sbtc_reserve.color).toBe("YELLOW");
      expect(r.signals.sbtc_reserve.recommendation).toMatch(/^sBTC reserve below full backing, covered by recent payouts: /);
      expect(r.decision).toBe("BLOCKED");
    } finally {
      restore();
    }
    expect(urls.filter((u) => u.startsWith("https://mempool.space/")).sort()).toEqual([
      `https://mempool.space/api/address/${LIVE}`,
      `https://mempool.space/api/address/${LIVE}/txs/chain`,
      `https://mempool.space/api/address/${LIVE}/txs/chain/${page[0].txid}`,
      "https://mempool.space/api/blocks/tip/height",
    ]);
  });
});

describe("the class: an unverified reserve is DEGRADED with its reason, never a broken peg", () => {
  const cases: [string, ReturnType<typeof io>, "GREEN" | "YELLOW" | "RED" | "ERROR"][] = [
    ["fully backed", io(today), "GREEN"],
    ["backed 99.7%", io(holding(0.997)), "YELLOW"],
    ["backed 90%", io(holding(0.9)), "RED"],
    ["the signers' address empty", io(holding(0)), "ERROR"],
    ["the signers' address holding dust", io((a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 546, spent_txo_sum: 0 } } })), "ERROR"],
    ["mempool.space down", io(() => ({ failed: "HTTP 503" })), "ERROR"],
    ["mempool.space not found", io(() => ({ failed: "HTTP 404" })), "ERROR"],
    ["mempool.space throttled", io(() => ({ failed: "throttled, HTTP 429" })), "ERROR"],
    ["the registry refusing", io(today, { signers: { body: { okay: false } } }), "ERROR"],
    ["the supply bare, not wrapped in ok", io(today, { supply: { body: { okay: true, result: "0x01" + "0".repeat(22) + "1a5ae13a81" } } }), "ERROR"],
  ];

  test("each reading's colour, and the verdict on a rebalance that is needed", async () => {
    const wrong: string[] = [];
    for (const [name, reads, want] of cases) {
      const { reserve, r } = await verdictWith(reads);
      const said = `${r.reason} ${r.blockers.join(" ")}`;
      if (reserve.color !== want) wrong.push(`${name}: ${reserve.color}, want ${want}`);
      if (want === "ERROR") {
        if (reserve.hodlmm_signal !== "DATA_UNAVAILABLE" || reserve.reserve_ratio !== null || reserve.score !== null || reserve.btc_reserve !== null) {
          wrong.push(`${name}: ${reserve.hodlmm_signal}, ratio ${reserve.reserve_ratio}, score ${reserve.score}, BTC ${reserve.btc_reserve}`);
        }
        if (r.decision !== "DEGRADED") wrong.push(`${name}: ${r.decision}`);
        if (!/could not verify the sBTC reserve/i.test(said)) wrong.push(`${name}: the reason is not said: "${said}"`);
        if (/peg unhealthy|de-peg|treat as red|unreachable/i.test(`${said} ${reserve.recommendation}`)) wrong.push(`${name}: "${said}"`);
      }
      if (want === "RED") {
        if (r.decision !== "BLOCKED") wrong.push(`${name}: ${r.decision}`);
        // The reason and the blocker each say what was measured: the reserve, verified short. Never a peg.
        const blocker = r.blockers.find((b) => b.startsWith("sbtc_reserve:")) ?? "";
        if (!/verified below its backing/.test(r.reason) || !/verified below its backing/.test(blocker)) wrong.push(`${name}: "${said}"`);
        if (/peg unhealthy|de-peg/i.test(said)) wrong.push(`${name}: "${said}"`);
      }
      if (want === "GREEN" && r.decision !== "REBALANCE") wrong.push(`${name}: ${r.decision}`);
      // YELLOW: the rebalance waits for GREEN, as the engine's does, and is never called safe.
      if (want === "YELLOW") {
        if (r.decision !== "BLOCKED") wrong.push(`${name}: ${r.decision}`);
        if (!/waits until the sBTC reserve reads GREEN/.test(r.reason) || !r.blockers.some((b) => b.startsWith("sbtc_reserve: YELLOW"))) wrong.push(`${name}: "${said}"`);
        if (/safe to rebalance|acceptable risk|verified below/i.test(said)) wrong.push(`${name}: "${said}"`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("a withdrawal settling never blocks a rebalance as a shortfall; a gap that outlasts the window still does", () => {
  test("the 4 December case, read before the burn: YELLOW, the rebalance waits for GREEN as the engine's does, and nothing says the reserve was verified short", async () => {
    const { reserve, r } = await verdictWith(dec4(978_796));
    expect(reserve.color).toBe("YELLOW");
    expect(reserve.recommendation).toContain("which is what a withdrawal still settling looks like");
    expect(reserve.recommendation).toContain("It cannot yet be told apart from a loss.");
    expect(reserve.recommendation).not.toMatch(/not a finding that sBTC is short|explains? the gap|A withdrawal is settling/);
    expect(r.decision).toBe("BLOCKED");
    expect(r.reason).toMatch(/waits until the sBTC reserve reads GREEN/);
    // YELLOW passes with time, so it says when to look again, and that nothing is held back from leaving.
    const wait = new Date(String(r.retry_after)).getTime() - Date.now();
    expect(wait > 3_500_000 && wait <= 3_600_000).toBe(true);
    expect(r.reason).toContain("Check again in an hour. Withdrawing is not held back.");
    expect(`${r.reason} ${r.blockers.join(" ")} ${reserve.recommendation}`).not.toMatch(/verified below|covers only|peg unhealthy/i);
  });

  test("the same gap once the payout is older than the window is RED, and the rebalance is blocked as verified below its backing", async () => {
    const { reserve, r } = await verdictWith(dec4(978_794 + arbiter.RESERVE_SETTLING_BLOCKS));
    expect(reserve.color).toBe("RED");
    expect(r.decision).toBe("BLOCKED");
    expect(r.reason).toMatch(/verified below its backing/);
    expect(r.reason).toContain("Moving capital while sBTC is short of bitcoin risks value loss.");
    // Blocked says what the position is, never that it is safe to keep.
    expect(r.reason).toEndWith("Left where it is, the position earns no fees. This verdict is about rebalancing only: it does not say the position is safe to keep.");
    expect(r.reason).not.toMatch(/safe position/);
  });

  test("more payments in the window than are read: YELLOW, said as payouts not all counted, never as covered or just under full backing, and the rebalance waits", async () => {
    for (const share of [0.9, 0.997]) {
      const { reserve, r } = await verdictWith({ ...io(holding(share)), addressTxs: async (_a: string, after: string | null) => flooded(979_170)(after) });
      expect([reserve.color, r.decision]).toEqual(["YELLOW", "BLOCKED"]);
      expect(reserve.recommendation).toStartWith("sBTC reserve below full backing, recent payouts not all counted: the signers' address");
      expect(r.reason).toMatch(/waits until the sBTC reserve reads GREEN/);
    }
  });

  test("an address that held the reserve and lost it is RED, never 'could not verify': the rebalance is blocked, saying what the check can and cannot tell", async () => {
    const { reserve, r } = await verdictWith(gone(978_900));
    expect([reserve.color, reserve.reserve_left_address, reserve.btc_reserve]).toEqual(["RED", true, 0]);
    expect(r.decision).toBe("BLOCKED");
    expect(r.reason).toContain("the sBTC reserve is missing from the signers' address, so it is gone or kept at a kind of address this check does not know (ratio: 0.0000). Moving capital before it is known which risks value loss.");
    expect(r.blockers).toEqual(["sbtc_reserve: RED, reserve ratio 0.0000, missing from the signers' address"]);
    // Blocked says what the position is, never that it is safe to keep.
    expect(r.reason).toEndWith("Left where it is, the position earns no fees. This verdict is about rebalancing only: it does not say the position is safe to keep.");
    expect(r.reason).not.toMatch(/safe position/);
    expect(reserve.recommendation).toStartWith("sBTC reserve missing from its address: over half of the bitcoin behind sBTC is missing: the signers' address");
    // Two blocks after the payout it is not yet told apart from the signers moving house.
    expect((await verdictWith(gone(978_796))).reserve.color).toBe("YELLOW");
  });
});

describe("what the arbiter says never argues with the reading it stands beside", () => {
  test("a ratio just under a line is cut, never rounded onto it, in the signal, the reason and the blocker", async () => {
    const red = await verdictWith(io(holding(0.9949996)));
    expect([red.reserve.color, red.reserve.reserve_ratio]).toEqual(["RED", 0.994999]);
    expect(red.r.blockers).toEqual(["sbtc_reserve: RED, reserve ratio 0.9949, verified below its backing"]);
    expect(red.r.reason).toContain("was verified below its backing (ratio: 0.9949).");
    expect(red.reserve.recommendation).toContain("covers only 99.49% of circulating sBTC");
    const yellow = await verdictWith(io(holding(0.9989996)));
    expect([yellow.reserve.color, yellow.reserve.reserve_ratio]).toEqual(["YELLOW", 0.998999]);
    expect(yellow.r.blockers[0]).toStartWith("sbtc_reserve: YELLOW, reserve ratio 0.9989: ");
    const green = arbiter.reserveSignalFrom(await arbiter.readReserve(io(holding(0.9999996))));
    expect([green.color, green.reserve_ratio]).toEqual(["GREEN", 0.999999]);
    expect(green.recommendation).toStartWith("sBTC backed within 0.1%");
  });

  test("a reserve this skill has outgrown is not 'fix data sources': only an update reads it", async () => {
    const unread = { verified: false as const, btc_reserve: null, sbtc_circulating: 2480, signer_address: LIVE };
    const verdict = async (reading: Parameters<typeof arbiter.reserveSignalFrom>[0]) => {
      const reserve = arbiter.reserveSignalFrom(reading);
      const restore = stubPool();
      try { return { reserve, r: await arbiter.evaluateArbiter(WALLET, "dlmm_1", { reserve: async () => reserve }) }; }
      finally { restore(); }
    };
    const outgrown = await verdict({ ...unread, why: "sBTC's signers contract lists 201 transactions, and this check reads no more than 200. Reading again will not change that: this skill needs updating", needs_update: true });
    expect([outgrown.reserve.needs_update, outgrown.r.decision]).toEqual([true, "DEGRADED"]);
    expect(outgrown.r.reason).toEndWith("this skill needs updating. This is not a finding that sBTC is unbacked.). Do not rebalance on this result. Retrying will not read the reserve until this skill is updated.");
    const later = await verdict({ ...unread, why: "mempool.space did not answer" });
    expect("needs_update" in later.reserve).toBe(false);
    expect(later.r.reason).toEndWith("Do not rebalance on this result. Fix data sources before retrying.");
  });
});

describe("a wallet with no position is told there is nothing to rebalance, whatever the reserve reads", () => {
  const NONE = "No HODLMM position found for this wallet on pool dlmm_1, so there is nothing to rebalance.";
  const cases: [string, ReturnType<typeof io>, "GREEN" | "YELLOW" | "RED", boolean][] = [
    ["fully backed", io(today), "GREEN", false],
    ["backed 99.7%", io(holding(0.997)), "YELLOW", false],
    ["backed 90%, verified below its backing", io(holding(0.9)), "RED", false],
    ["missing from its address", gone(978_900), "RED", true],
  ];

  test("on GREEN, YELLOW and both kinds of RED the reason is that sentence, and no part of it says to deploy, deposit or add", async () => {
    for (const [name, reads, colour, left] of cases) {
      const reserve = arbiter.reserveSignalFrom(await arbiter.readReserve(reads));
      // The endpoint's own answer for a wallet with no bins in a pool it lists.
      const restore = stubPool((url) => (url.includes("/positions/")
        ? Response.json({ detail: `Pool dlmm_1 not found or user ${WALLET} has no pool bins` }, { status: 404 })
        : null));
      let r: Awaited<ReturnType<typeof arbiter.evaluateArbiter>>;
      try { r = await arbiter.evaluateArbiter(WALLET, "dlmm_1", { reserve: async () => reserve }); }
      finally { restore(); }
      expect([name, reserve.color, reserve.reserve_left_address]).toEqual([name, colour, left]);
      expect([name, r.status, r.signals.bin_guardian.in_range]).toEqual([name, "ok", null]);
      expect([name, r.reason]).toEqual([name, NONE]);
      expect(r.reason, name).not.toMatch(/deploy|deposit|\badd/i);
      // The reserve's own colour and recommendation travel in the same answer, not in the sentence.
      expect([name, r.signals.sbtc_reserve.color, r.signals.sbtc_reserve.recommendation]).toEqual([name, colour, reserve.recommendation]);
    }
  });
});
