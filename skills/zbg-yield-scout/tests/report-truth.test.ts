/**
 * The report never states a total, an option or a break price as complete when part of it was not counted or read.
 *
 * Run: bun test skills/zbg-yield-scout/tests/report-truth.test.ts
 *
 * Plain version, five things a person was told that were not true:
 * - A Granite supplier read "Total portfolio: $77.93 (wallet: $77.93 + deployed: $0)": the Granite supply was left
 *   out of the total without a word. The same when Granite could not be read, or held a loan account, and when
 *   Zest could not be read: the Zest row said UNKNOWN and the total below it was stated as complete.
 * - With every rate unread, the best move said "No yield opportunities currently available. Hold your assets in
 *   wallet." and dropped the warning that a HODLMM position was out of range.
 * - The Granite option was labelled "sBTC Supply" and sized from the wallet's sBTC, though Granite takes aeUSDC only.
 * - With the wallet unread, the total said "no price for ;" and the idle row said "no price": the reason was wrong.
 * - A break price the chain answered with an error, or with bytes that are not a price, was read as $0 with the pool
 *   named beside it.
 */
import { describe, expect, test } from "bun:test";
import * as scoutModule from "../zbg-yield-scout.ts";

const api = scoutModule as unknown as Record<string, Function> & Record<string, unknown>;
const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const LIVE = await Bun.file(new URL("./fixtures/break-price-2026-12-07.json", import.meta.url).pathname).json();

const VALUED = { sbtc: { amount: 0.001, usd: 48.54 }, stx: { amount: 5, usd: 1.09, locked: 0 }, usdcx: { amount: 28.3, usd: 28.3 } };
const UNREAD = { sbtc: { amount: null, usd: null }, stx: { amount: null, usd: null, locked: null }, usdcx: { amount: null, usd: null } };
const ZEST_NONE = { has_position: false, state: "none", detail: "No Zest position", holdings: [], debt: [] };
const GRANITE: Record<string, Record<string, unknown>> = {
  none: { has_position: false, state: "none", detail: "No supply or loan on Granite" },
  supply: { has_position: true, state: "held", detail: "Active aeUSDC supply on Granite (1000.5 LP shares)", lp_shares: "1000500000", loan: false },
  loan: { has_position: true, state: "held", detail: "A Granite borrowing account stands", lp_shares: "0", loan: true },
  both: { has_position: true, state: "held", detail: "Active aeUSDC supply on Granite (1000.5 LP shares); a loan", lp_shares: "1000500000", loan: true },
  unknown: { has_position: false, state: "unknown", detail: "Could not read Granite (the LP share balance)" },
};
const RANKED = { protocols: ["Zest", "Granite", "HODLMM"], out_of: 3, not_read: [] };

function pool(over: Record<string, unknown> = {}) {
  return {
    pool_id: 1, name: "sBTC-USDCx-10bps", in_range: true, active_bin: 520, user_bins: { min: 518, max: 522, count: 5 }, dlp_shares: "1",
    holdings: { token_x: "sbtc", amount_x: 0.0002, token_y: "usdcx", amount_y: 10 }, estimated_value_usd: 19.71, ...over,
  };
}

function result(over: { wallet?: unknown; granite?: unknown; zest?: unknown; pools?: unknown[]; hodlmmUnread?: unknown[]; options?: unknown[]; best?: unknown } = {}) {
  const pools = over.pools ?? [];
  return {
    status: "ok", wallet: WALLET,
    what_you_have: over.wallet ?? VALUED,
    zbg_positions: { zest: over.zest ?? ZEST_NONE, granite: over.granite ?? GRANITE.none, hodlmm: { has_position: pools.length > 0, pools, unread: over.hodlmmUnread ?? [] } },
    smart_options: over.options ?? [], ranking_measured: RANKED,
    best_move: over.best ?? { recommendation: "x", idle_capital_usd: 77.93, opportunity_cost_daily_usd: 0.01 },
    break_prices: { hodlmm_range_exit_low_usd: null, hodlmm_range_exit_high_usd: null, hodlmm_range_exit_pool: null, hodlmm_range_exit_unread: null, granite_liquidation_usd: null, current_sbtc_price_usd: 48539 },
    data_sources: [], rendered_report: "", error: null,
  } as never;
}

const totalLine = (report: string) => report.split("\n").find((l) => l.startsWith("**Total portfolio")) ?? "";

describe("what a Granite holder reads as their total", () => {
  test("a Granite supplier is never told deployed is $0: the total says it is not complete and names the Granite supply", () => {
    const line = totalLine(api.renderReport(result({ granite: GRANITE.supply })));
    expect(line).not.toMatch(/deployed: \$0\)/);
    expect(line).toMatch(/not complete/);
    expect(line).toMatch(/Not counted, not valued here: the Granite supply \(1000\.5 LP shares\)\./);
  });

  test("when Granite could not be read, the total names Granite as not counted", () => {
    const line = totalLine(api.renderReport(result({ granite: GRANITE.unknown })));
    expect(line).toMatch(/not complete/);
    expect(line).toMatch(/Not counted, could not be read: Granite\./);
  });

  test("a Granite loan account is named as not counted, never folded into a complete total", () => {
    const line = totalLine(api.renderReport(result({ granite: GRANITE.loan })));
    expect(line).toMatch(/not complete/);
    expect(line).toMatch(/Not counted: the Granite borrowing account/);
  });

  test("with nothing left out, the total reads as it always did", () => {
    const line = totalLine(api.renderReport(result({ pools: [pool()] })));
    expect(line).toBe("**Total portfolio: $97.64** (wallet: $77.93 + deployed: $19.71)");
  });
});

describe("the class: every position state behind the total", () => {
  test("the total says 'not complete' exactly when something is not counted, and names each thing left out", () => {
    const zests: Record<string, unknown> = {
      none: ZEST_NONE,
      priced: { has_position: true, state: "held", detail: "", holdings: [{ asset: "sBTC", amount: 0.0001, value_usd: 4.85 }], debt: [] },
      unpriced: { has_position: true, state: "held", detail: "", holdings: [{ asset: "sBTC", amount: 0.0001, value_usd: null }], debt: [] },
      loan: { has_position: true, state: "held", detail: "", holdings: [{ asset: "sBTC", amount: 0.0001, value_usd: 4.85 }], debt: ["STX"] },
    };
    const pools: Record<string, unknown[]> = { none: [], valued: [pool()], unvalued: [pool({ holdings: null, estimated_value_usd: null })] };
    const wallets: Record<string, unknown> = { valued: VALUED, unread: UNREAD };
    const wrong: string[] = [];
    for (const [g, granite] of Object.entries(GRANITE)) for (const [z, zest] of Object.entries(zests)) for (const [h, held] of Object.entries(pools)) for (const [w, wallet] of Object.entries(wallets)) {
      const tag = `granite ${g}, zest ${z}, hodlmm ${h}, wallet ${w}`;
      const report = api.renderReport(result({ granite, zest, pools: held, wallet }));
      const line = totalLine(report);
      // A Zest loan leaves nothing held out of the total: it is said beside it, not counted as missing.
      const leftOut = g !== "none" || z === "unpriced" || h === "unvalued";
      if (leftOut !== /not complete/.test(line) && w === "valued") wrong.push(`${tag}: "${line}"`);
      if (g !== "none" && !/Granite/.test(line)) wrong.push(`${tag}: Granite not named in "${line}"`);
      if (/deployed: \$[0-9.]+\)/.test(line) && leftOut) wrong.push(`${tag}: a deployed figure stated as complete in "${line}"`);
      if (/Deployed Total\*\*/.test(report) && leftOut) wrong.push(`${tag}: a Deployed Total row stated as complete`);
      if (w === "unread" && !/Total portfolio: unknown\*\* \(wallet: could not be read/.test(line)) wrong.push(`${tag}: "${line}"`);
      if (/no price for ;|no price for \)/.test(report)) wrong.push(`${tag}: an empty reason in the report`);
      if (z === "loan" && !/Not subtracted: the Zest loan in STX\./.test(line)) wrong.push(`${tag}: the Zest loan not said beside the total: "${line}"`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the class: every Zest, Granite and HODLMM state behind the total", () => {
  const ZESTS: Record<string, unknown> = {
    none: ZEST_NONE,
    read: { has_position: true, state: "held", detail: "Supplied on Zest v2: 0.0001 sBTC", holdings: [{ asset: "sBTC", shares: "1", amount: 0.0001, value_usd: 4.85 }], debt: [] },
    unvalued: { has_position: true, state: "held", detail: "Supplied on Zest v2: 3 stSTX", holdings: [{ asset: "stSTX", shares: "1", amount: 3, value_usd: null }], debt: [] },
    unknown: { has_position: false, state: "unknown", detail: "Could not read Zest, so a position there is not known either way", holdings: [], debt: [] },
  };
  // A Granite position that was read and is held is never valued here, so "held" is always an unvalued state.
  const GRANITES: Record<string, unknown> = { none: GRANITE.none, held: GRANITE.supply, loan: GRANITE.loan, unknown: GRANITE.unknown };
  const HODLMMS: Record<string, { pools: unknown[]; unread: unknown[] }> = {
    none: { pools: [], unread: [] },
    read: { pools: [pool()], unread: [] },
    unvalued: { pools: [pool({ holdings: null, estimated_value_usd: null })], unread: [] },
    unknown: { pools: [], unread: [{ pool_id: 1, name: "sBTC-USDCx-10bps" }] },
  };
  const WALLETS: Record<string, unknown> = { valued: VALUED, unread: UNREAD };

  test("an unread or unvalued protocol never yields a complete total, each is named, and a total with everything read is complete", () => {
    const wrong: string[] = [];
    for (const [z, zest] of Object.entries(ZESTS)) for (const [g, granite] of Object.entries(GRANITES))
    for (const [h, hodlmm] of Object.entries(HODLMMS)) for (const [w, wallet] of Object.entries(WALLETS)) {
      const tag = `zest ${z}, granite ${g}, hodlmm ${h}, wallet ${w}`;
      const report: string = api.renderReport(result({ zest, granite, pools: hodlmm.pools, hodlmmUnread: hodlmm.unread, wallet }));
      const line = totalLine(report);
      const leftOut = z === "unknown" || z === "unvalued" || g !== "none" || h === "unknown" || h === "unvalued";
      if (leftOut) {
        if (/^\*\*Total portfolio: \$/.test(line)) wrong.push(`${tag}: a complete total: "${line}"`);
        if (/deployed: \$[0-9.]+\)/.test(line)) wrong.push(`${tag}: a deployed figure stated as complete: "${line}"`);
        if (report.includes("| **Deployed Total** |")) wrong.push(`${tag}: a Deployed Total row stated as complete`);
        if (w === "valued" && !/^\*\*Total portfolio: not complete, \$[0-9.]+ counted\*\*/.test(line)) wrong.push(`${tag}: "${line}"`);
      } else if (w === "valued" && !/^\*\*Total portfolio: \$[0-9.]+\*\* \(wallet: \$77\.93 \+ deployed: \$[0-9.]+\)$/.test(line)) {
        wrong.push(`${tag}: everything was read, yet the total is not said as complete: "${line}"`);
      }
      if (w === "unread" && !/^\*\*Total portfolio: unknown\*\*/.test(line)) wrong.push(`${tag}: "${line}"`);
      const named: Array<[boolean, RegExp]> = [
        [z === "unknown", /Not counted, could not be read: Zest\./],
        [z === "unvalued", /Not counted, no price: 3 stSTX on Zest\./],
        [g === "unknown", /Not counted, could not be read: Granite\./],
        [g === "held", /Not counted, not valued here: the Granite supply/],
        [g === "loan", /Not counted: the Granite borrowing account/],
        [h === "unknown", /Not counted, could not be read: HODLMM sBTC-USDCx-10bps\./],
        [h === "unvalued", /Not counted, no value: HODLMM sBTC-USDCx-10bps/],
      ];
      for (const [applies, sentence] of named) {
        if (applies && !sentence.test(line)) wrong.push(`${tag}: ${sentence} not said in "${line}"`);
        if (!applies && sentence.test(line)) wrong.push(`${tag}: ${sentence} said of something that was counted: "${line}"`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("with every Zest read failing, the Zest row says unknown and the total is not stated as complete", () => {
    const report: string = api.renderReport(result({ zest: ZESTS.unknown }));
    expect(report).toMatch(/\| Zest     \| \*\*UNKNOWN\*\* \|/);
    expect(totalLine(report)).toBe("**Total portfolio: not complete, $77.93 counted** (wallet: $77.93 + deployed, counted part: $0) Not counted, could not be read: Zest.");
  });
});

describe("the best move never names an option it could not size", () => {
  const granite = { protocol: "Granite", pool: "aeUSDC Supply", apy_pct: 9, daily_usd: null, monthly_usd: null, gas_to_enter_stx: 0.05, note: "", not_sized: "Granite takes aeUSDC only, which this scan neither reads nor prices" };
  const hodlmm = { protocol: "HODLMM", pool: "sBTC-USDCx-10bps", apy_pct: 4, daily_usd: 0.0085, monthly_usd: 0.26, gas_to_enter_stx: 0.05, note: "" };
  const NO_POOLS = { has_position: false, pools: [], unread: [] };

  test("with Granite at the top of the ranking, the best option is the first one sized from the wallet", () => {
    const best = api.getBestMove(VALUED, ZEST_NONE, GRANITE.none, NO_POOLS, [granite, hodlmm], RANKED);
    expect(best.recommendation).toMatch(/Best option: HODLMM sBTC-USDCx-10bps at 4% APY/);
    expect(best.recommendation).not.toMatch(/Granite/);
    expect(best.opportunity_cost_daily_usd).toBe(Math.round((77.93 * 4 / 100 / 365) * 1e4) / 1e4);
  });

  test("with only an unsized option, no dollar figure is given and the reason it is not sized is said", () => {
    const best = api.getBestMove(VALUED, ZEST_NONE, GRANITE.none, NO_POOLS, [granite], RANKED);
    expect(best.recommendation).not.toMatch(/\$[0-9.]+\/day/);
    expect(best.recommendation).not.toMatch(/No yield opportunities currently available/);
    expect(best.recommendation).toMatch(/Granite aeUSDC Supply pays 9% APY but is not sized: Granite takes aeUSDC only/);
    expect(best.opportunity_cost_daily_usd).toBeNull();
  });
});

describe("a wallet coin with no checked price", () => {
  test("the best move gives the same reason as the report: no checked price", () => {
    const unpriced = { ...VALUED, stx: { amount: 5, usd: null, locked: 0 } };
    const best = api.getBestMove(unpriced, ZEST_NONE, GRANITE.none, { has_position: false, pools: [], unread: [] }, [], RANKED);
    expect(best.recommendation).toMatch(/No checked price for STX, so what is in the wallet is not valued\./);
    expect(best.recommendation).not.toMatch(/No price could be read/);
  });
});

describe("what a person reads when the wallet could not be read", () => {
  test("the total, the idle row, the opportunity cost and each option give the true reason, never 'no price'", () => {
    const report = api.renderReport(result({
      wallet: UNREAD,
      options: [{ protocol: "Zest", pool: "sBTC Supply", apy_pct: 4, daily_usd: null, monthly_usd: null, gas_to_enter_stx: 0.03, note: "" }],
      best: { recommendation: "Could not read your wallet balances", idle_capital_usd: null, opportunity_cost_daily_usd: null },
    }));
    expect(totalLine(report)).toMatch(/^\*\*Total portfolio: unknown\*\* \(wallet: could not be read;/);
    expect(report).toMatch(/\| Idle in wallet \| unknown: the wallet could not be read \|/);
    expect(report).toMatch(/\| Opportunity cost \| unknown: the wallet could not be read \|/);
    expect(report).toMatch(/\| 1 \| Zest \| sBTC Supply \| 4% \| wallet not read \| wallet not read \|/);
    expect(report).not.toMatch(/no price/);
  });
});

describe("what the best move says when no option could be ranked", () => {
  const OUT = { has_position: true, pools: [pool({ in_range: false, name: "sBTC-USDCx-10bps" })], unread: [] };
  const IN = { has_position: true, pools: [pool()], unread: [] };
  const NO_POOLS = { has_position: false, pools: [], unread: [] };

  test("with every rate unread, an out-of-range warning is kept and the person is told the rates could not be read", () => {
    const ranking = { protocols: [], out_of: 3, not_read: ["Granite supply rate", "HODLMM pool rates", "Zest sBTC rate"] };
    const said = api.getBestMove(VALUED, ZEST_NONE, GRANITE.none, OUT, [], ranking).recommendation;
    expect(said).toMatch(/OUT OF RANGE \(sBTC-USDCx-10bps\)/);
    expect(said).toMatch(/could not be read/);
    expect(said).toMatch(/this is not a finding that nothing pays/);
    expect(said).not.toMatch(/rates that were read/);
    expect(said).not.toMatch(/Hold your assets in wallet/);
    expect(said).not.toMatch(/No yield opportunities currently available/);
  });

  test("the class: every mix of rates read and pools held gives a sentence true for that mix", () => {
    const wrong: string[] = [];
    const rankings: Record<string, unknown> = {
      all: RANKED,
      some: { protocols: ["Granite"], out_of: 3, not_read: ["HODLMM pool rates"] },
      none: { protocols: [], out_of: 3, not_read: ["Granite supply rate", "HODLMM pool rates", "Zest sBTC rate"] },
    };
    const optionSets: Record<string, unknown[]> = {
      empty: [],
      zero: [{ protocol: "Granite", pool: "aeUSDC Supply", apy_pct: 0, daily_usd: null, monthly_usd: null, gas_to_enter_stx: 0.05, note: "" }],
    };
    for (const [r, ranking] of Object.entries(rankings)) for (const [p, hodlmm] of Object.entries({ out: OUT, in: IN, none: NO_POOLS })) for (const [o, options] of Object.entries(optionSets)) {
      const tag = `rates ${r}, pools ${p}, options ${o}`;
      const said: string = api.getBestMove(VALUED, ZEST_NONE, GRANITE.none, hodlmm, options, ranking).recommendation;
      if (p === "out" && !/OUT OF RANGE/.test(said)) wrong.push(`${tag}: warning dropped in "${said}"`);
      if (r !== "all" && !/could not be read/.test(said)) wrong.push(`${tag}: unread rates not said in "${said}"`);
      if (r !== "all" && /Hold your assets in wallet/.test(said)) wrong.push(`${tag}: told to hold on unread rates: "${said}"`);
      if (r === "none" && /No yield opportunities currently available/.test(said)) wrong.push(`${tag}: "${said}"`);
      if (r === "none" && /rates that were read/.test(said)) wrong.push(`${tag}: speaks of rates read when none were: "${said}"`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the Granite option", () => {
  test("is labelled by the coin Granite takes, aeUSDC, and is never sized from the wallet's sBTC", async () => {
    const original = globalThis.fetch;
    // Every other rate read fails here, so the Granite row is the only option and nothing else can stand in for it.
    globalThis.fetch = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    try {
      const granite = { ...GRANITE.none, supply_rate_read: true, supply_apy_pct: 5.2, utilization_pct: 60, borrow_apr_pct: 8.7, max_ltv_pct: 70 };
      const { options } = await api.getSmartOptions(VALUED, granite);
      const row = options.find((o: { protocol: string }) => o.protocol === "Granite");
      expect(row.pool).toMatch(/aeUSDC/);
      expect(row.pool).not.toMatch(/sBTC/);
      expect(row.daily_usd).toBeNull();
      expect(row.monthly_usd).toBeNull();
      expect(row.note).toMatch(/aeUSDC/);
      // In the report its blank figures say it is not sized, never that a price was missing.
      const report = api.renderReport(result({ options: [row] }));
      expect(report).toMatch(/\| 1 \| Granite \| aeUSDC Supply \| 5\.2% \| not sized \| not sized \|/);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("a break price the chain did not give", () => {
  const POOL1 = { pool_id: 1, name: "sBTC-USDCx-10bps", in_range: true, active_bin: 154, user_bins: { min: 154, max: 154, count: 1 }, dlp_shares: "1", holdings: null, estimated_value_usd: null };
  const HELD = { has_position: true, pools: [POOL1], unread: [] };
  type Shape = { name: string; answer: { okay: boolean; result?: string } | "throws" };
  const BAD: Shape[] = [
    { name: "an err response", answer: { okay: true, result: "0x0801" + "0".repeat(31) + "1" } },
    { name: "an ok holding an int", answer: { okay: true, result: "0x0700" + "0".repeat(31) + "5" } },
    { name: "a bare uint with no ok", answer: { okay: true, result: "0x01" + "0".repeat(31) + "5" } },
    { name: "bytes that are not Clarity", answer: { okay: true, result: "0xzz" } },
    { name: "a uint cut short", answer: { okay: true, result: "0x070100000000" } },
    { name: "a uint with bytes after it", answer: { okay: true, result: LIVE.dlmm_1.get_bin_price_at_active + "00" } },
    { name: "an ok holding zero", answer: { okay: true, result: "0x0701" + "0".repeat(32) } },
    { name: "okay false", answer: { okay: false } },
    { name: "okay with no result", answer: { okay: true } },
    { name: "the call throws", answer: "throws" },
  ];
  const readWith = (low: Shape["answer"], high: Shape["answer"]) => {
    let n = 0;
    return async (_c: string, fn: string) => {
      if (fn === "get-pool") return { okay: true, result: LIVE.dlmm_1.get_pool };
      const a = n++ === 0 ? low : high;
      if (a === "throws") throw new Error("socket hang up");
      return a;
    };
  };
  const GOOD = { okay: true, result: LIVE.dlmm_1.get_bin_price_at_active };

  test("the class: an answer that is not a price is never $0, counts no source, and the reason is said", async () => {
    const wrong: string[] = [];
    for (const shape of BAD) for (const side of ["low", "high", "both"] as const) {
      const tag = `${shape.name} on ${side}`;
      const read = readWith(side === "high" ? GOOD : shape.answer, side === "low" ? GOOD : shape.answer);
      const { breakPrices: bp, sources } = await api.getBreakPrices(HELD, GRANITE.none, 48539, read);
      const lowBad = side !== "high", highBad = side !== "low";
      if (lowBad && bp.hodlmm_range_exit_low_usd !== null) wrong.push(`${tag}: low ${bp.hodlmm_range_exit_low_usd}`);
      if (highBad && bp.hodlmm_range_exit_high_usd !== null) wrong.push(`${tag}: high ${bp.hodlmm_range_exit_high_usd}`);
      if (lowBad && sources.includes("hodlmm-bin-price-low")) wrong.push(`${tag}: low counted as a source`);
      if (highBad && sources.includes("hodlmm-bin-price-high")) wrong.push(`${tag}: high counted as a source`);
      if (!(typeof bp.hodlmm_range_exit_unread === "string" && /sBTC-USDCx-10bps/.test(bp.hodlmm_range_exit_unread))) wrong.push(`${tag}: no reason naming the pool (${bp.hodlmm_range_exit_unread})`);
      if (!lowBad && bp.hodlmm_range_exit_low_usd !== 46841.52) wrong.push(`${tag}: the good low side was lost (${bp.hodlmm_range_exit_low_usd})`);
      if (!highBad && bp.hodlmm_range_exit_high_usd !== 46841.52) wrong.push(`${tag}: the good high side was lost (${bp.hodlmm_range_exit_high_usd})`);
    }
    expect(wrong).toEqual([]);
  });

  test("a clean answer on both sides gives both exits and no reason", async () => {
    const { breakPrices: bp } = await api.getBreakPrices(HELD, GRANITE.none, 48539, readWith(GOOD, GOOD));
    expect(bp).toMatchObject({ hodlmm_range_exit_low_usd: 46841.52, hodlmm_range_exit_high_usd: 46841.52, hodlmm_range_exit_unread: null });
  });

  test("the report says the exit could not be read, and never prints $0 for it", () => {
    const r = result({ pools: [POOL1] }) as unknown as { break_prices: Record<string, unknown> };
    r.break_prices = { ...r.break_prices, hodlmm_range_exit_pool: "sBTC-USDCx-10bps", hodlmm_range_exit_high_usd: 46841.52, hodlmm_range_exit_unread: "the low exit of sBTC-USDCx-10bps: the chain answered with an error, not a price" };
    const report = api.renderReport(r as never);
    expect(report).toMatch(/\| HODLMM range exit \(low, sBTC-USDCx-10bps\) \| not read \|/);
    expect(report).toMatch(/\| HODLMM range exit \(high, sBTC-USDCx-10bps\) \| \*\*\$46,841\.52\*\* \|/);
    expect(report).toContain("Range exit not read: the low exit of sBTC-USDCx-10bps: the chain answered with an error, not a price.");
    expect(report).not.toMatch(/range exit[^|]*\| \*\*\$0\*\*/);
  });
});
