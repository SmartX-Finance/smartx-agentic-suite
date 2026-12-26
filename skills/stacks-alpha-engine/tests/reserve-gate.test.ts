/**
 * A deposit is never refused because the reserve check read the wrong address, and a reserve that could not be
 * verified is never told to a person as a reason to exit.
 *
 * Run: bun test skills/stacks-alpha-engine/tests/reserve-gate.test.ts
 *
 * Plain version: on 7 December 2026 every deposit was refused with "PoR signal: DATA_UNAVAILABLE ... writes are
 * refused" and "Run 'emergency' to withdraw all positions". The engine read the bitcoin at the address the sBTC
 * registry's aggregate key implies, which the signers emptied on 20 October when they moved the reserve to a
 * script-path address built from the registry's signer set. sBTC was fully backed (1,131.94 BTC for 1,131.94 sBTC).
 * Now the engine reads the signers' current address, a verified healthy reserve lets a write through to the next
 * gate, and a reserve that could not be verified holds writes back without telling anyone to withdraw.
 *
 * The answers are the ones read live on 7 December 2026 (the reserve check's fixture).
 */
import { describe, expect, test } from "bun:test";
import * as engineModule from "../stacks-alpha-engine.ts";
import { flooded, keptUp, quiet, signersSince } from "../../sbtc-proof-of-reserve/tests/hiro-answers.ts";

const engine = engineModule as unknown as Record<string, Function> & Record<string, unknown>;
const REC = await Bun.file(new URL("../../sbtc-proof-of-reserve/tests/fixtures/reserve-2026-12-07.json", import.meta.url).pathname).json();
const SRC = await Bun.file(new URL("../stacks-alpha-engine.ts", import.meta.url).pathname).text();
const LIVE = "bc1psptt20t7g8u0sz629k4y27c8lqd3kh6zqds4937s2hxecl7d7afsrhteyx";

type Answer = { body: unknown } | { failed: string };

function io(
  address: (a: string) => Answer = (a) => (a === LIVE ? { body: REC.signers_address } : { failed: "HTTP 400" }),
  over: { signers?: Answer; supply?: Answer; tip?: Answer; txs?: (a: string, after: string | null) => Answer } = {},
) {
  const asked: string[] = [];
  return {
    asked,
    io: {
      callRead: async (contract: string, fn: string): Promise<Answer> => {
        asked.push(`${contract}::${fn}`);
        return fn === "get-current-signer-data" ? over.signers ?? { body: REC.signer_data } : over.supply ?? { body: REC.supply };
      },
      addressInfo: async (a: string) => { asked.push(`address ${a}`); return address(a); },
      tipHeight: async (): Promise<Answer> => { asked.push("tip"); return over.tip ?? { body: 979170 }; },
      // No payout in the window unless a test gives one.
      addressTxs: async (a: string, after: string | null): Promise<Answer> => { asked.push(`history ${a}`); return over.txs ? over.txs(a, after) : quiet; },
      // Stacks kept up with every Bitcoin block, and the signers took over at block 978,000.
      stacksBurnBlocks: async (): Promise<Answer> => { asked.push("Stacks' Bitcoin blocks"); return keptUp(over.tip && "body" in over.tip ? over.tip.body as number : 979_170); },
      signerChanges: async (): Promise<Answer> => { asked.push("signer changes"); return signersSince(over.signers ?? { body: REC.signer_data }, 978_000); },
    },
  };
}
const holding = (ratio: number) => (a: string): Answer => ({ body: { address: a, chain_stats: { funded_txo_sum: Math.round(113193859713 * ratio), spent_txo_sum: 0 } } });

/**
 * 4 December 2026: two 51 BTC withdrawals paid out from the signers' address in Bitcoin block 978,794 against about
 * 2,480 sBTC, read at 978,796 before the burn. The recipient is a stand-in.
 */
const settling = () => io((a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 237_800_000_000, spent_txo_sum: 0 } } }), {
  supply: { body: { okay: true, result: "0x0701" + (248_000_000_000).toString(16).padStart(32, "0") } },
  tip: { body: 978_796 },
  txs: (_a, after) => ({
    body: after !== null ? [] : [{
      txid: "ab".repeat(32), status: { confirmed: true, block_height: 978_794 },
      vin: [{ prevout: { scriptpubkey_address: LIVE, value: 247_000_000_000 } }],
      vout: [{ scriptpubkey_address: LIVE, value: 236_800_000_000 }, { scriptpubkey_address: "bc1q-a-withdrawal-recipient", value: 10_200_000_000 }],
    }],
  }),
});
/**
 * The address received 2,480 BTC under its signers, and all of it was paid out in Bitcoin block 978,794. A stand-in
 * for a loss of more than half; the recipient is made up.
 */
const gone = (tip: number) => io((a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 248_000_000_000, spent_txo_sum: 248_000_000_000 } } }), {
  supply: { body: { okay: true, result: "0x0701" + (248_000_000_000).toString(16).padStart(32, "0") } }, tip: { body: tip },
  txs: (_a, after) => ({ body: after !== null ? [] : [{
    txid: "cd".repeat(32), status: { confirmed: true, block_height: 978_794 },
    vin: [{ prevout: { scriptpubkey_address: LIVE, value: 248_000_000_000 } }],
    vout: [{ scriptpubkey_address: "bc1q-somewhere-else", value: 248_000_000_000 }],
  }] }),
});
/** Writes that add sBTC exposure, and the two that only take it away. */
const ADDS = ["deploy", "migrate", "rebalance", "borrow"];
const TAKES_AWAY = ["withdraw", "repay"];

describe("the engine's reserve check on the answers read on 7 December", () => {
  test("it reads the signers' current address and finds sBTC fully backed", async () => {
    const { asked, io: reads } = io();
    const r = await engine.checkReserve(reads);
    expect(r.signal).toBe("GREEN");
    expect(r.signer_address).toBe(LIVE);
    expect(r.btc_reserve).toBe(1131.9390533);
    expect(r.sbtc_circulating).toBe(1131.93859713);
    expect(typeof r.score).toBe("number");
    expect(asked.some((a) => a.includes("aggregate-pubkey"))).toBe(false);
  });

  test("its own reads ask the registry's signer set, the token's supply and the derived address, never the aggregate key", async () => {
    const urls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/sbtc-registry/get-current-signer-data")) return Response.json(REC.signer_data);
      if (url.endsWith("/sbtc-token/get-total-supply")) return Response.json(REC.supply);
      if (url.endsWith(`/address/${LIVE}`)) return Response.json(REC.signers_address);
      return new Response("not here", { status: 404 });
    }) as typeof fetch;
    let r: Record<string, unknown>;
    try {
      r = await engine.checkReserve();
    } finally {
      globalThis.fetch = original;
    }
    expect(r.signal).toBe("GREEN");
    expect(r.signer_address).toBe(LIVE);
    expect(urls.map((u) => u.replace(/^https?:\/\/[^/]+/, "")).sort()).toEqual([
      `/api/address/${LIVE}`,
      "/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-registry/get-current-signer-data",
      "/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-token/get-total-supply",
    ]);
  });

  test("below full backing its own reads also ask the chain tip and the signers' recent history, and the 4 December payout reads as settling", async () => {
    const urls: string[] = [];
    const original = globalThis.fetch;
    const page = [{
      txid: "ab".repeat(32), status: { confirmed: true, block_height: 978_794 },
      vin: [{ prevout: { scriptpubkey_address: LIVE, value: 247_000_000_000 } }],
      vout: [{ scriptpubkey_address: LIVE, value: 236_800_000_000 }, { scriptpubkey_address: "bc1q-a-withdrawal-recipient", value: 10_200_000_000 }],
    }];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/sbtc-registry/get-current-signer-data")) return Response.json(REC.signer_data);
      if (url.endsWith("/sbtc-token/get-total-supply")) return Response.json({ okay: true, result: "0x0701" + (248_000_000_000).toString(16).padStart(32, "0") });
      if (url.endsWith(`/address/${LIVE}`)) return Response.json({ address: LIVE, chain_stats: { funded_txo_sum: 237_800_000_000, spent_txo_sum: 0 } });
      if (url.endsWith("/blocks/tip/height")) return Response.json(978_796);
      if (url.endsWith("/extended/v2/burn-blocks?limit=30")) return Response.json(keptUp(978_796).body);
      if (url.endsWith(`/address/${LIVE}/txs/chain`)) return Response.json(page);
      if (url.endsWith(`/address/${LIVE}/txs/chain/${page[0].txid}`)) return Response.json([]);
      return new Response("not here", { status: 404 });
    }) as typeof fetch;
    let r: Record<string, unknown>;
    try {
      r = await engine.checkReserve();
    } finally {
      globalThis.fetch = original;
    }
    expect(r.signal).toBe("YELLOW");
    expect(String(r.recommendation)).toMatch(/^sBTC reserve below full backing, covered by recent payouts: /);
    expect(urls.map((u) => u.replace(/^https?:\/\/[^/]+/, "")).filter((u) => u.startsWith("/api/")).sort()).toEqual([
      `/api/address/${LIVE}`,
      `/api/address/${LIVE}/txs/chain`,
      `/api/address/${LIVE}/txs/chain/${page[0].txid}`,
      "/api/blocks/tip/height",
    ]);
  });

  test("'fully backed' only at 100% or more; between 99.9% and 100% it says 'backed within 0.1%' and still refuses nothing", async () => {
    const just = await engine.checkReserve(io(holding(0.9995)).io);
    expect(just.signal).toBe("GREEN");
    expect(String(just.recommendation)).toMatch(/^sBTC backed within 0\.1%: /);
    expect(String(just.recommendation)).not.toMatch(/fully backed/);
    for (const command of [...ADDS, ...TAKES_AWAY]) expect(engine.reserveRefusal(just, command)).toBeNull();
    expect(String((await engine.checkReserve(io(holding(1)).io)).recommendation)).toMatch(/^sBTC fully backed: /);
  });

  test("a verified healthy reserve refuses nothing: the write goes on to the next gate", async () => {
    const r = await engine.checkReserve(io().io);
    for (const command of [...ADDS, ...TAKES_AWAY]) expect(engine.reserveRefusal(r, command)).toBeNull();
  });
});

describe("the class: what each reserve reading does to each write", () => {
  // MISSING is the RED of a reserve that left its address: refused like any RED, and pointing at no withdrawal.
  const readings: [string, ReturnType<typeof io>["io"], "GREEN" | "YELLOW" | "RED" | "MISSING" | "DATA_UNAVAILABLE"][] = [
    ["fully backed", io().io, "GREEN"],
    ["backed 99.7%", io(holding(0.997)).io, "YELLOW"],
    ["two 51 BTC withdrawals settling, as on 4 December", settling().io, "YELLOW"],
    ["backed 90%", io(holding(0.9)).io, "RED"],
    ["everything paid out two blocks ago", gone(978_796).io, "YELLOW"],
    ["everything paid out 106 blocks ago", gone(978_900).io, "MISSING"],
    ["the signers' address empty", io(holding(0)).io, "DATA_UNAVAILABLE"],
    ["the signers' address holding 30%, as while a sweep is on its way", io(holding(0.3)).io, "DATA_UNAVAILABLE"],
    ["mempool.space down", io(() => ({ failed: "HTTP 503" })).io, "DATA_UNAVAILABLE"],
    ["mempool.space throttled", io(() => ({ failed: "throttled, HTTP 429" })).io, "DATA_UNAVAILABLE"],
    ["the address's history not read, with the balance short", io(holding(0.997), { txs: () => ({ failed: "HTTP 503" }) }).io, "DATA_UNAVAILABLE"],
    ["the registry throttled", io(undefined, { signers: { failed: "throttled, HTTP 429" } }).io, "DATA_UNAVAILABLE"],
    ["the supply an err", io(undefined, { supply: { body: { okay: true, result: "0x0801" + "0".repeat(32) } } }).io, "DATA_UNAVAILABLE"],
    ["the read throwing", {
      callRead: async () => { throw new Error("socket hang up"); }, addressInfo: async () => ({ failed: "x" }),
      tipHeight: async () => ({ failed: "x" }), addressTxs: async () => ({ failed: "x" }),
      stacksBurnBlocks: async () => ({ failed: "x" }), signerChanges: async () => ({ failed: "x" }),
    }, "DATA_UNAVAILABLE"],
  ];

  test("only GREEN lets a write that adds sBTC exposure through; withdraw and repay always go through; only a reserve verified short points at an emergency withdrawal", async () => {
    const wrong: string[] = [];
    for (const [name, reads, want] of readings) {
      const r = await engine.checkReserve(reads);
      if (r.signal !== (want === "MISSING" ? "RED" : want)) wrong.push(`${name}: ${r.signal}, want ${want}`);
      if (/treat as red/i.test(r.recommendation)) wrong.push(`${name}: "${r.recommendation}"`);
      if (want === "DATA_UNAVAILABLE") {
        if (r.reserve_ratio !== null || r.score !== null || r.btc_reserve !== null) wrong.push(`${name}: ratio ${r.reserve_ratio}, score ${r.score}, BTC ${r.btc_reserve}`);
        if (!/could not verify/i.test(r.recommendation) || !/not a finding that sBTC is unbacked/i.test(r.recommendation)) wrong.push(`${name}: "${r.recommendation}"`);
      }
      for (const command of [...ADDS, ...TAKES_AWAY]) {
        const refusal = engine.reserveRefusal(r, command) as { refusal_reasons: string[]; action?: { description: string } } | null;
        const said = refusal ? `${refusal.refusal_reasons.join(" ")} ${refusal.action?.description ?? ""}` : "";
        const refuse = want !== "GREEN" && ADDS.includes(command);
        if ((refusal !== null) !== refuse) wrong.push(`${name}, ${command}: refused ${refusal !== null} on ${r.signal}`);
        if (refusal && /emergency/i.test(said) !== (want === "RED")) wrong.push(`${name}, ${command}: "${said}"`);
        if (refusal && /treat as red/i.test(said)) wrong.push(`${name}, ${command}: "${said}"`);
        if (refusal && want === "DATA_UNAVAILABLE" && !/could not be verified/i.test(said)) wrong.push(`${name}, ${command}: the refusal does not say why: "${said}"`);
        if (refusal && !/withdraw and repay/i.test(said)) wrong.push(`${name}, ${command}: does not say what still goes through: "${said}"`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("the 4 December case: a deposit waits while the withdrawal settles, said as settling, never as a shortfall or an emergency", async () => {
    const r = await engine.checkReserve(settling().io);
    expect(r.signal).toBe("YELLOW");
    const said = JSON.stringify(engine.reserveRefusal(r, "deploy"));
    expect(String(r.recommendation)).toMatch(/^sBTC reserve below full backing, covered by recent payouts: /);
    expect(said).toContain("which is what a withdrawal still settling looks like");
    expect(said).toContain("It cannot yet be told apart from a loss.");
    expect(said).not.toMatch(/not a finding that sBTC is short|explains? the gap|A withdrawal is settling/);
    expect(said).not.toMatch(/emergency|verified below|covers only/i);
    expect(engine.reserveRefusal(r, "withdraw")).toBeNull();
    expect(engine.reserveRefusal(r, "repay")).toBeNull();
  });

  test("RED refuses a write that adds exposure in exactly these words, points at 'emergency', and scores 0", async () => {
    const r = await engine.checkReserve(io(holding(0.9)).io);
    expect(engine.reserveRefusal(r, "deploy")).toEqual({
      refusal_reasons: [`PoR signal: RED, ${r.recommendation}`],
      action: { description: "Write refused. Run 'emergency' to withdraw all positions; withdraw and repay also go through." },
    });
    expect(r.recommendation).toMatch(/^sBTC reserve verified below its backing: BTC reserve covers only 90\.00% of circulating sBTC \(/);
    expect(r.recommendation).toMatch(/Emergency withdrawal recommended\.$/);
    expect(r.score).toBe(0);
    expect(r.reserve_left_address).toBe(false);
  });

  test("an address that held the reserve and lost it: RED, saying so, never 'could not verify'", async () => {
    const r = await engine.checkReserve(gone(978_900).io);
    expect([r.signal, r.btc_reserve, r.reserve_left_address]).toEqual(["RED", 0, true]);
    expect(r.recommendation).toMatch(/^sBTC reserve missing from its address: over half of the bitcoin behind sBTC is missing: /);
    // The signers may only have moved it, so nobody is told to withdraw on it, and the ways out stay open.
    expect(r.recommendation).toEndWith("This check cannot tell which, so on its own it is not a reason to withdraw: look for word from sBTC on where its reserve is.");
    expect(engine.reserveRefusal(r, "deploy")).toEqual({
      refusal_reasons: [`PoR signal: RED, ${r.recommendation}`],
      action: { description: "Write refused: it would add sBTC exposure. Withdraw and repay still go through." },
    });
    expect(JSON.stringify([r, engine.reserveRefusal(r, "deploy")])).not.toMatch(/withdrawal recommended|Run 'emergency'/);
    expect(engine.reserveRefusal(r, "withdraw")).toBeNull();
    expect(engine.reserveRefusal(r, "repay")).toBeNull();
  });

  test("more payments in the window than are read: YELLOW, said as payouts not all counted, never as covered or just under full backing", async () => {
    const page = flooded(979_170);
    for (const share of [0.9, 0.997]) {
      const r = await engine.checkReserve(io(holding(share), { txs: (_a: string, after: string | null) => page(after) }).io);
      expect(r.signal).toBe("YELLOW");
      expect(r.recommendation).toStartWith("sBTC reserve below full backing, recent payouts not all counted: the signers' address");
      expect(engine.reserveRefusal(r, "deploy")?.refusal_reasons[0]).toStartWith("PoR signal: YELLOW, ");
    }
  });
});

describe("what the engine says never argues with the reading it stands beside", () => {
  test("a ratio just under a line is cut, never rounded onto it: 0.9949996 is RED and reported under 0.995", async () => {
    const wrong: string[] = [];
    for (const [share, signal, ratio, says] of [
      [0.9949996, "RED", 0.994999, "covers only 99.49% of circulating sBTC"],
      [0.9989996, "YELLOW", 0.998999, "(99.89%), just under full backing"],
      [0.9999996, "GREEN", 0.999999, "sBTC backed within 0.1%"],
      [0.99501, "YELLOW", 0.995009, "(99.50%), just under full backing"],
      [0.99901, "GREEN", 0.99901, "sBTC backed within 0.1%"],
      [1, "GREEN", 1, "sBTC fully backed"],
    ] as const) {
      const r = await engine.checkReserve(io(holding(share)).io);
      if (r.signal !== signal || r.reserve_ratio !== ratio || !String(r.recommendation).includes(says)) wrong.push(`${share}: ${r.signal}, ${r.reserve_ratio}, "${r.recommendation}"`);
      const rows = (engine.reserveReportRows(r) as string[]).join("\n");
      if (!rows.includes(`| Reserve ratio | ${ratio} |`)) wrong.push(`${share}: the report says ${rows}`);
    }
    expect(wrong).toEqual([]);
  });

  test("a reserve this skill has outgrown is not 'try again later': the list only grows, so only an update reads it", () => {
    const unread = { verified: false, btc_reserve: null, sbtc_circulating: 2480, signer_address: LIVE };
    const outgrown = engine.reserveResultFrom({ ...unread, why: "sBTC's signers contract lists 201 transactions, and this check reads no more than 200. Reading again will not change that: this skill needs updating", needs_update: true });
    expect(outgrown.needs_update).toBe(true);
    expect(outgrown.recommendation).toEndWith("this skill needs updating. This is not a finding that sBTC is unbacked; writes wait until it reads.");
    expect(engine.reserveRefusal(outgrown, "deploy").action.description).toBe("Write refused until the sBTC reserve can be verified. Withdraw and repay still go through.");
    // Every other reason is one a later read can cure.
    const later = engine.reserveResultFrom({ ...unread, why: "mempool.space did not answer" });
    expect("needs_update" in later).toBe(false);
    expect(engine.reserveRefusal(later, "deploy").action.description).toBe("Write refused until the sBTC reserve can be verified. Withdraw and repay still go through. Try again later.");
  });

  test("no refusal reason passes 800 characters, on the longest figures each reading can carry", () => {
    // What shows a reason cuts it at 800. The longest: every amount with eight decimals, a seven digit block, a long stall.
    const window = { from: 1, blocks: 184, stalled: 160 };
    const figures = { verified: true, signer_address: LIVE, sbtc_circulating: 12_481.12345678, settling: false, window };
    const under = `the signers' address ${LIVE} holds 1,234.56789012 BTC against 12,481.12345678 sBTC in circulation, under half`;
    const readings: Record<string, unknown> = {
      "missing, part still there": { ...figures, signal: "RED", ratio: 0.4, btc_reserve: 4_234.56789012, paid_out_btc: 1_123.45678901, since_block: 9_812_345, cut: null },
      "missing, none there": { ...figures, signal: "RED", ratio: 0, btc_reserve: 0.00012345, paid_out_btc: 1_123.45678901, since_block: 9_812_345, cut: null },
      "verified short": { ...figures, signal: "RED", ratio: 0.9, btc_reserve: 11_234.56789012, paid_out_btc: 123.45678901, since_block: null, cut: null },
      "under half, payouts not all counted": { ...figures, signal: "YELLOW", ratio: 0.4, btc_reserve: 4_234.56789012, paid_out_btc: 1_123.45678901, since_block: 9_812_345, cut: 200 },
      "under half, settling or moving": { ...figures, signal: "YELLOW", ratio: 0.4, btc_reserve: 4_234.56789012, paid_out_btc: 8_246.45678901, settling: true, since_block: 9_812_345, cut: null },
      "outgrown": { verified: false, btc_reserve: null, sbtc_circulating: 12_481.12345678, signer_address: LIVE, needs_update: true, why: `${under}, and whether it held the reserve before could not be checked: sBTC's signers contract lists 12345 transactions, and this check reads no more than 200. Reading again will not change that: this skill needs updating` },
      "at neither address": { verified: false, btc_reserve: null, sbtc_circulating: 12_481.12345678, signer_address: LIVE, why: `${under}, and so does the one before it: the address the signers used before it, ${LIVE}, holds 1,234.56789012 BTC. It can look like that for a short while as the signers move the reserve. If it goes on, the reserve is gone or the signers keep it at a kind of address this check does not know, so it is not read either way` },
    };
    const lengths = Object.entries(readings).map(([name, reading]) => [name, engine.reserveRefusal(engine.reserveResultFrom(reading), "deploy").refusal_reasons[0].length] as const);
    expect(lengths.filter(([, n]) => n > 800)).toEqual([]);
    // And the measure is of the real sentences: the longest is the missing reserve with part of it still there.
    expect(lengths.sort((a, b) => b[1] - a[1])[0][0]).toBe("missing, part still there");
  });
});

describe("the write path and the report use that rule", () => {
  test("every write passes the reserve through the one refusal rule, after 'emergency' has returned", () => {
    expect(SRC).toMatch(/const reserve = await checkReserve\(\);[\s\S]*if \(command === "emergency"\) \{[\s\S]*?\n  \}\n\n  \/\/ The reserve gate[^\n]*\n(?:  \/\/[^\n]*\n)*  const reserveRefused = reserveRefusal\(reserve, command\);\n  if \(reserveRefused\) return \{ status: "refused", command, scout, reserve, \.\.\.reserveRefused \};\n\n  \/\/ Step 3: Guardian check/);
    expect(SRC).not.toMatch(/reserve\.signal === "RED" \|\| reserve\.signal === "DATA_UNAVAILABLE"/);
  });

  test("the report never shows an unverified reserve as a figure, and names the address it read", async () => {
    const r = await engine.checkReserve(io(() => ({ failed: "HTTP 503" })).io);
    const lines = (engine.reserveReportRows(r) as string[]).join("\n");
    expect(lines).toContain("| BTC at the signers' address | not verified |");
    expect(lines).toContain("| Signers' address | ");
    const green = (engine.reserveReportRows(await engine.checkReserve(io().io)) as string[]).join("\n");
    expect(green).toContain(`| Signers' address | ${LIVE} |`);
    expect(green).toContain("| BTC at the signers' address | 1,131.9390533 BTC |");
  });
});

describe("the scan's report and headline give no advice to put money in, whatever the reserve reads", () => {
  const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
  // A wallet holding 0.0025 sBTC and 40 STX, both priced.
  const read = engine.walletRead(
    { stx: { balance: "40000000", locked: "0" }, fungible_tokens: { "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token::sbtc-token": { balance: "250000" } } },
    { usd: { sbtc: 48539, stx: 0.218683, usdcx: 0.999707, usdh: 0.987576, ststx: 0.261578, zest: 0.0905, leo: 0.0001 }, unread: {}, sources: [] },
  ) as Record<string, unknown>;
  /** An option for a coin the wallet holds: the tier the report lists first. */
  const held = { tier: "deploy_now", protocol: "Zest", pool: "sBTC Supply (v2)", token_needed: "sBTC", apy_pct: 4, daily_usd: 0.01, monthly_usd: 0.3, gas_to_enter_stx: 0.03, swap_cost_note: null, note: "Supply sBTC.", ytg_ratio: 5, ytg_profitable: true, sides: "single", gates: "not-measured" };
  const OUT = { pool_id: "dlmm_1", name: "sBTC-USDCx-10bps", in_range: false, active_bin: 547, user_bins: { count: 3, min: 500, max: 508 }, estimated_value_usd: 38.76 };
  const gate = { ok: true, status: "not-applicable", value: null, pool_id: null, pool_name: null, source: "no pool to measure" };
  const guardian = { can_proceed: true, refusals: [], slippage: gate, volume: gate, gas: { ok: true, status: "pass", estimated_stx: 0.01, source: "Hiro" }, cooldown: { ok: true, remaining_hours: 0 }, prices: { ok: true, detail: "every price checked" } };

  const headline = (outOfRange: string[], over: Record<string, unknown> = {}) => engine.scanHeadline({
    options: [held], walletUsd: 130, idleCapital: 130, outOfRange, ratesUnread: [], balancesAvailable: true, unavailable: [], unpriced: [], ...over,
  }) as { recommendation: string; idle_capital_usd: number | null; opportunity_cost_daily_usd: number | null };
  const scan = (outOfRange: boolean) => ({
    status: "ok", wallet: W, available: read.available, balances: read.balances, prices: read.prices,
    positions: {
      zest: { has_position: false, state: "none", detail: "No sBTC supply on Zest v2" },
      hermetica: { has_position: false, exchange_rate: 1.222641, detail: "Exchange rate: 1.222641 USDh/sUSDh" },
      granite: { has_position: false, state: "none", detail: "No aeUSDC supply on Granite LP", accepted_token: "aeUSDC" },
      hodlmm: { has_position: outOfRange, pools: outOfRange ? [OUT] : [], unread: [] },
    },
    options: [held], best_move: headline(outOfRange ? [OUT.name] : []),
    break_prices: { hodlmm_range_exit_low_usd: null, hodlmm_range_exit_high_usd: null, hodlmm_range_exit_pool: null, hodlmm_range_exit_unread: null, current_sbtc_price_usd: 48539 },
    data_sources: [],
  });
  const PUSH = /deploy now|missed|consider rebalanc|then deploy|then deposit|then stake|comes first|get via|swap first|swap part|swap into|\bneed [a-z]|acquire to unlock|how to get|profitable|negligible|worth doing|your call/i;
  const reserves: [string, () => ReturnType<typeof io>["io"], string, boolean][] = [
    ["fully backed", () => io().io, "GREEN", false],
    ["backed 99.7%", () => io(holding(0.997)).io, "YELLOW", false],
    ["backed 90%, verified below its backing", () => io(holding(0.9)).io, "RED", false],
    ["missing from its address", () => gone(978_900).io, "RED", true],
    ["mempool.space down, so not verified", () => io(() => ({ failed: "HTTP 503" })).io, "DATA_UNAVAILABLE", false],
  ];

  test("with options for coins the wallet holds, on GREEN, YELLOW, both kinds of RED and a reserve not verified: no 'deploy now', no 'missed'", async () => {
    expect(typeof engine.renderReport).toBe("function");
    expect(headline([]).recommendation).toBe("Best option: Zest sBTC Supply (v2) (sBTC) at 4% APY (~$0.01/day).");
    for (const [name, reads, signal, left] of reserves) {
      const reserve = await engine.checkReserve(reads());
      expect([name, reserve.signal, reserve.reserve_left_address]).toEqual([name, signal, left]);
      const report: string = engine.renderReport(scan(false), reserve, guardian);
      // The options are listed under what the wallet holds, with the headline as it stands alone.
      expect(report, name).toContain("### With what you already hold\n| # | Protocol |");
      expect(report, name).toContain("| 1 | Zest | sBTC Supply (v2) | sBTC | 4% |");
      expect(report, name).toContain("> Best option: Zest sBTC Supply (v2) (sBTC) at 4% APY (~$0.01/day).\n");
      expect([name, PUSH.exec(report)?.[0] ?? null]).toEqual([name, null]);
      // Whether a write would go through is the safety table's to say, and it says so on this reading.
      expect(report, name).toContain(`| **Can execute writes?** | **${signal === "GREEN" ? "YES" : "NO"}** |`);
    }
  });

  test("with a position out of range, on every one of those readings: the fact, and no 'consider rebalancing'", async () => {
    const said = "WARNING: 1 HODLMM position(s) OUT OF RANGE (sBTC-USDCx-10bps). Out of range, a position earns no fees.";
    expect(headline([OUT.name]).recommendation).toBe(said);
    // The sentences built beside it still read whole: the unread rates after it, and the note used when balances were not read.
    expect(headline([OUT.name], { ratesUnread: ["Zest sBTC rate"] }).recommendation)
      .toBe(`${said} Some rates could not be read this run (Zest sBTC rate), so an option may be missing.`);
    expect(headline([OUT.name], { balancesAvailable: false, unavailable: ["Hiro balances"] }).recommendation)
      .toEndWith("Run the scan again. Your deployed positions did read: 1 HODLMM position(s) OUT OF RANGE (sBTC-USDCx-10bps).");
    expect(headline([OUT.name], { unpriced: ["LEO"] }).recommendation).toBe(`${said} Dollar values are incomplete: No checked price, so not valued: LEO.`);
    for (const [name, reads] of reserves) {
      const report: string = engine.renderReport(scan(true), await engine.checkReserve(reads()), guardian);
      expect(report, name).toContain(`> ${said}\n`);
      expect(report, name).toContain("sBTC-USDCx-10bps **OUT OF RANGE** bin 547");
      expect([name, PUSH.exec(report)?.[0] ?? null]).toEqual([name, null]);
    }
  });

  /**
   * Every row the engine's own option builders give three wallets: one holding only STX, one holding only USDCx and
   * one holding nothing. Between them: a pair with one side held, a pair with neither, a single coin a swap away, and
   * a row for a coin not held from each of Zest, Hermetica, Granite and HODLMM.
   */
  const USDCX = "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx::usdcx-token";
  const PRICES = { usd: { sbtc: 48539, stx: 0.218683, usdcx: 0.999707, usdh: 0.987576, ststx: 0.261578, zest: 0.0905, leo: 0.0001 }, unread: {}, sources: [] };
  const POOLS = { data: [
    { poolId: "dlmm_1", apr24h: 16.62, tvlUsd: 192157, volumeUsd1d: 285000, poolStatus: true },
    { poolId: "dlmm_3", apr24h: 7.92, tvlUsd: 1091857, volumeUsd1d: 90000, poolStatus: true },
    { poolId: "dlmm_6", apr24h: 15.94, tvlUsd: 60221, volumeUsd1d: 40000, poolStatus: true },
  ] };
  /** The third entry is true for a wallet whose sBTC is supplied on Zest: held, and not in the wallet. */
  const wallets: [string, { stx: { balance: string; locked: string }; fungible_tokens: Record<string, unknown> }, boolean][] = [
    ["only STX", { stx: { balance: "40000000", locked: "0" }, fungible_tokens: {} }, false],
    ["only USDCx", { stx: { balance: "0", locked: "0" }, fungible_tokens: { [USDCX]: { balance: "50000000" } } }, false],
    ["nothing", { stx: { balance: "0", locked: "0" }, fungible_tokens: {} }, false],
    ["sBTC supplied on Zest, none in the wallet", { stx: { balance: "0", locked: "0" }, fungible_tokens: {} }, true],
    ["STX all locked in stacking", { stx: { balance: "40000000", locked: "40000000" }, fungible_tokens: {} }, false],
  ];
  /**
   * Said of a person and not of their wallet. The engine sees only what is free in the wallet, so "you hold none" is
   * false for sBTC supplied on Zest or sitting in a pool, and for STX locked in stacking.
   */
  const HOLDS = /You hold no|You hold none|You do not hold|You hold neither/;
  /** Sections 4 and 5 of a report: the options and the verdict. */
  const optionsAndVerdict = (report: string) => report.slice(report.indexOf("## 4. Yield Options"), report.indexOf("## 6. Break Prices"));
  type Row = { tier: string; protocol: string; pool: string; sides: string; note: string; swap_cost_note: string | null; ytg_profitable: boolean | null };

  async function built(body: (typeof wallets)[number][1], suppliedOnZest = false) {
    const wallet = engine.walletRead(body, PRICES) as Record<string, unknown>;
    // As the scan does: options are sized from what can move, so STX locked in stacking is taken out first.
    const free = engine.withoutLockedStx(wallet.balances, BigInt(body.stx.locked), PRICES.usd.stx);
    const original = globalThis.fetch;
    globalThis.fetch = (async () => Response.json(POOLS)) as unknown as typeof fetch;
    try {
      const got = await engine.getYieldOptions(free, wallet.prices,
        { has_position: false, detail: "", accepted_token: "aeUSDC", supply_apy_pct: 3, supply_rate_read: true, utilization_pct: 50, borrow_apr_pct: 5 },
        { has_position: false, detail: "", susdh_balance: 0, exchange_rate: 1.28, apy_estimate_pct: 5, cooldown_seconds: 604800, staking_enabled: true },
        { has_position: suppliedOnZest, state: suppliedOnZest ? "held" : "none", detail: "", supply_apy_pct: 4, utilization_pct: 50, other_rates: { STX: { supply_apy_pct: 3, utilization_pct: 40 }, USDCx: { supply_apy_pct: 5, utilization_pct: 60 } } });
      expect(got.ratesUnread).toEqual([]);
      return { wallet, options: got.options as Row[] };
    } finally {
      globalThis.fetch = original;
    }
  }
  const scanOf = (wallet: Record<string, unknown>, options: Row[]) => ({
    ...scan(false), available: wallet.available, balances: wallet.balances, prices: wallet.prices, options,
    best_move: engine.scanHeadline({ options, walletUsd: 10, idleCapital: 10, outOfRange: [], ratesUnread: [], balancesAvailable: true, unavailable: [], unpriced: [] }),
  });

  test("the engine's own rows for a swap away and for a coin not held say what the pool takes and what the wallet holds, on every reading, and tell nobody to swap, get, deposit or stake", async () => {
    const kinds = new Set<string>();
    const said: Record<string, string> = {};
    for (const [who, body, suppliedOnZest] of wallets) {
      const { wallet, options } = await built(body, suppliedOnZest);
      for (const o of options) {
        kinds.add(`${o.tier} ${o.protocol} ${o.sides}`);
        said[`${who}: ${o.protocol} ${o.pool}`] = `${o.swap_cost_note ?? "-"} | ${o.note}`;
        // What SmartX is handed: the option itself, and the headline it would carry if it were ranked first.
        const words = `${o.swap_cost_note ?? ""} ${o.note} ${engine.verdictLine(o, 0.01)}`;
        expect([who, o.pool, PUSH.exec(words)?.[0] ?? null]).toEqual([who, o.pool, null]);
        expect([who, o.pool, HOLDS.exec(words)?.[0] ?? null]).toEqual([who, o.pool, null]);
      }
      const s = scanOf(wallet, options);
      expect([who, PUSH.exec(s.best_move.recommendation)?.[0] ?? null]).toEqual([who, null]);
      expect([who, HOLDS.exec(s.best_move.recommendation)?.[0] ?? null]).toEqual([who, null]);
      for (const [name, reads] of reserves) {
        const report: string = engine.renderReport(s, await engine.checkReserve(reads()), guardian);
        expect([who, name, PUSH.exec(report)?.[0] ?? null]).toEqual([who, name, null]);
        expect([who, name, HOLDS.exec(optionsAndVerdict(report))?.[0] ?? null]).toEqual([who, name, null]);
        expect(optionsAndVerdict(report), `${who}, ${name}`).toContain("## 5. Verdict");
        if (options.some((o) => o.tier === "swap_first")) expect(report, `${who}, ${name}`).toContain("### Needs a swap from what you hold\n| # | Protocol |");
        if (options.some((o) => o.tier === "acquire_to_unlock")) expect(report, `${who}, ${name}`).toContain("### Needs a coin that is not free in your wallet\n| Protocol | Pool | Token needed | APY | Note |");
        if (options.some((o) => o.tier === "swap_first" && o.sides !== "single")) expect(report, `${who}, ${name}`).toContain("That takes both sides: a one sided deposit sits outside the active bin");
      }
    }
    // Every kind was really built, so none of the above passed on an empty list.
    for (const kind of [
      "swap_first HODLMM one", "swap_first HODLMM neither", "swap_first Hermetica single", "swap_first Granite single",
      "acquire_to_unlock Zest single", "acquire_to_unlock Hermetica single", "acquire_to_unlock Granite single", "acquire_to_unlock HODLMM neither",
    ]) expect([kind, kinds.has(kind)]).toEqual([kind, true]);
    // The words themselves, one of each kind.
    expect(said["only STX: HODLMM STX-USDCx-10bps"]).toStartWith("The wallet has STX free, and no USDCx: the pool takes both at the active bin | Fee-based LP.");
    expect(said["only STX: HODLMM sBTC-USDCx-10bps"]).toStartWith("Neither sBTC nor USDCx is free in the wallet: the pool takes both at the active bin | Fee-based LP.");
    expect(said["only USDCx: Hermetica USDh Staking (sUSDh)"]).toBe("USDCx -> USDh on Bitflow (~0.1-0.3% fee + gas) | Takes USDh, staked into sUSDh. The wallet has USDCx free, and no USDh. Unstaking waits 7 days for this wallet, read from Hermetica.");
    expect(said["only USDCx: Granite aeUSDC Lending LP"]).toBe("USDCx -> aeUSDC on Bitflow (~0.01% fee, stablecoin pair) | Takes aeUSDC. The wallet has USDCx free, and no aeUSDC.");
    expect(said["nothing: Zest sBTC Supply (v2)"]).toBe("- | Takes sBTC: none free in the wallet.");
    expect(said["nothing: Zest STX Supply (v2)"]).toBe("- | Takes STX: none free in the wallet.");
    expect(said["only USDCx: HODLMM STX-USDCx-10bps"]).toStartWith("The wallet has USDCx free, and no STX: the pool takes both at the active bin | Fee-based LP.");
    expect(said["nothing: Hermetica USDh Staking (sUSDh)"]).toBe("- | Takes USDh: none free in the wallet. Unstaking waits 7 days for this wallet, read from Hermetica.");
    expect(said["nothing: Granite aeUSDC Lending LP"]).toBe("- | Takes aeUSDC: none free in the wallet.");
    // The two wallets that hold a coin the engine cannot see in the wallet: the row is about the wallet, and true.
    expect(said["sBTC supplied on Zest, none in the wallet: Zest sBTC Supply (v2)"]).toBe("- | Takes sBTC: none free in the wallet.");
    expect(said["STX all locked in stacking: Zest STX Supply (v2)"]).toBe("- | Takes STX: none free in the wallet.");
  });

  test("the headline for an option a swap away ends on what the wallet holds, and the fee verdict states the ratio and no more", async () => {
    const { options } = await built(wallets[1][1]);
    const pick = (protocol: string, sides: string) => options.find((o) => o.tier === "swap_first" && o.protocol === protocol && o.sides === sides)!;
    expect(engine.verdictLine(pick("Hermetica", "single"), 0.01)).toEndWith(", about $0.01/day once you hold USDh. None is free in the wallet.");
    expect(engine.verdictLine(pick("HODLMM", "one"), 0.01)).toEndWith(", about $0.01/day once both sides are in the pool. One side is free in the wallet.");
    expect(engine.verdictLine(pick("HODLMM", "neither"), 0.01)).toEndWith(", about $0.01/day once both sides are in the pool. Neither side is free in the wallet.");
    const { wallet } = await built(wallets[1][1]);
    const reserve = await engine.checkReserve(io(holding(0.9)).io);
    const verdict = (flags: (boolean | null)[]) => {
      const rows = flags.map((f) => ({ ...pick("Granite", "single"), ytg_profitable: f }));
      return (engine.renderReport(scanOf(wallet, rows), reserve, guardian) as string).split("\n").filter((l) => l.startsWith("**YTG verdict:**") || / could not be weighed /.test(l));
    };
    expect(verdict([true, true])).toEqual(["**YTG verdict:** On all 2 options a week of yield is more than 3x the entry fee."]);
    expect(verdict([true])).toEqual(["**YTG verdict:** On the one option a week of yield is more than 3x the entry fee."]);
    expect(verdict([true, false, false])).toEqual(["**YTG verdict:** On 1 option a week of yield is more than 3x the entry fee, on 2 the entry fee is large next to a week of yield."]);
    expect(verdict([false, null])).toEqual(["**YTG verdict:** On every option the entry fee is large next to a week of yield.", "1 option could not be weighed against the entry fee: a price did not come back this run."]);
  });
});
