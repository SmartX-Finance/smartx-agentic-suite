/**
 * A dollar price is used only when two live sources agree on it, a missing one never fails the run or blocks a
 * withdrawal, and a swap's minimum is never built from a guessed price.
 *
 * Run: bun test skills/stacks-alpha-engine/tests/price-check.test.ts
 *
 * Plain version: the engine priced sBTC, STX, stSTX, ZEST and LEO from Tenero, and pegged USDCx, USDh and aeUSDC at
 * $1. On 7 December 2026 Tenero's token feed was dead and its `price_usd` frozen about 57% above the market (sBTC
 * $76,302 against about $48,540), so every one of those holdings was shown at about 1.6 times its value. Now a price
 * is used only when Bitflow's pool list and CoinGecko agree within 3%, the dollar coins included, and otherwise that
 * coin's dollar figures are null and the reason is said. A missing price no longer marks the scan degraded, and no
 * longer refuses every write.
 *
 * A swap first deposit (USDCx to USDh for Hermetica, USDCx to aeUSDC for Granite) set its minimum received with both
 * coins at $1, whatever their checked prices: with USDh at $0.9866, 1,000 USDCx should bring about 1,013.6 USDh, and
 * the minimum allowed 995, about 1.9% of slack instead of 0.5%. Now each leg is taken at its checked price; a dollar
 * coin with none is taken at $1 and the swap says so.
 *
 * The answers are the three feeds read in the same second on 7 December 2026 (the scout's fixture).
 */
import { describe, expect, test } from "bun:test";
import * as engineModule from "../stacks-alpha-engine.ts";
import * as scoutModule from "../../zbg-yield-scout/zbg-yield-scout.ts";

const engine = engineModule as unknown as Record<string, Function> & Record<string, unknown>;
const scout = scoutModule as unknown as Record<string, Function> & Record<string, unknown>;
const FEEDS = await Bun.file(new URL("../../zbg-yield-scout/tests/fixtures/price-feeds-2026-12-07.json", import.meta.url).pathname).json();
const NOW_S: number = FEEDS.read_at;
const ENGINE_SRC = await Bun.file(new URL("../stacks-alpha-engine.ts", import.meta.url).pathname).text();
const SCOUT_SRC = await Bun.file(new URL("../../zbg-yield-scout/zbg-yield-scout.ts", import.meta.url).pathname).text();

const SBTC = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token::sbtc-token";
const USDCX = "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx::usdcx-token";
const USDH = "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG.usdh-token-v1::usdh";
const AEUSDC = "SP3Y2ZSH8P7D50B0VBTSX11S7XSG24M1VB9YFQA4K.token-aeusdc::aeUSDC";
const ZEST = "SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7.zest-token::zest";
/** 0.0025 sBTC, 40 STX, 5 USDCx, 10 USDh, 3 aeUSDC and 100 ZEST. */
const HIRO = {
  stx: { balance: "40000000", locked: "0" },
  fungible_tokens: {
    [SBTC]: { balance: "250000" }, [USDCX]: { balance: "5000000" }, [USDH]: { balance: "1000000000" },
    [AEUSDC]: { balance: "3000000" }, [ZEST]: { balance: "100000000" },
  },
};
const checkedNow = () => engine.checkedPrices({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);

describe("what a person is shown for each coin", () => {
  test("the frozen Tenero price never reaches a person: every coin is valued at the price both live sources agree on", () => {
    const read = engine.walletRead(HIRO, checkedNow());
    // 0.0025 sBTC at $48,539 (Bitflow $48,547). Tenero's frozen $76,302 would give $190.76.
    expect(read.balances.sbtc.usd).toBe(121.35);
    expect(read.balances.stx.usd).toBe(8.75);
    expect(read.prices).toEqual({ sbtc: 48539, stx: 0.2187, usdcx: 0.999707, usdh: 0.987576, aeusdc: null, ststx: 0.261578, zest: null, leo: 4.392e-5 });
    expect(ENGINE_SRC).not.toContain("api.tenero.io");
  });

  test("a dollar coin is priced like any other coin, never pegged: USDh at 0.987576, not $1", () => {
    const read = engine.walletRead(HIRO, checkedNow());
    expect(read.balances.usdh.usd).toBe(9.88);
    expect(read.balances.usdcx.usd).toBe(5);
  });

  test("aeUSDC, which only one source lists, and ZEST, whose sources are 102% apart, are shown unpriced and named", () => {
    const read = engine.walletRead(HIRO, checkedNow());
    expect(read.balances.aeusdc).toMatchObject({ amount: 3, usd: null });
    expect(read.balances.zest).toMatchObject({ amount: 100, usd: null });
    const said = read.available.unpriced.join(" | ");
    expect(said).toMatch(/aeUSDC: [^|]*only one/);
    expect(said).toMatch(/ZEST: Bitflow \(\$0\.18323703\) and CoinGecko \(\$0\.090512\) are 102\.4% apart/);
    // Coins it does not hold are not listed: a missing price there changes no figure.
    expect(said).not.toMatch(/LEO|stSTX/);
  });

  test("a missing price never marks the scan degraded; a balance or a position read that failed still does", () => {
    const base = { balancesAvailable: true, zest: { state: "none", supply_apy_pct: 4 }, sourceCount: 10, hodlmm: { pools: [], unread: [] }, granite: { state: "none" } };
    expect(engine.scanStatus(base)).toBe("ok");
    expect(engine.scanStatus({ ...base, priceSbtcAvailable: false, priceStxAvailable: false, unpricedHolding: true })).toBe("ok");
    expect(engine.scanStatus({ ...base, balancesAvailable: false })).toBe("degraded");
    expect(engine.scanStatus({ ...base, granite: { state: "unknown" } })).toBe("degraded");
    expect(engine.scanStatus({ ...base, susdhRateUnread: true })).toBe("degraded");
  });
});

describe("the engine and the scout keep one price rule", () => {
  test("the shared block is word for word the same in both skills", () => {
    const block = (src: string) => {
      const start = src.indexOf("// ── Dollar prices: two live sources that agree");
      const end = src.indexOf("// End of the shared dollar price block.");
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return src.slice(start, end);
    };
    expect(block(ENGINE_SRC)).toBe(block(SCOUT_SRC));
  });

  test("both give the same prices on the same answers, whatever the answers are", () => {
    const shifted = structuredClone(FEEDS.bitflow);
    shifted.data[0].tokens.tokenX.priceUsd = 52000;
    const cases: Array<[unknown, unknown, number]> = [
      [{ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S],
      [{ body: shifted }, { body: FEEDS.coingecko }, NOW_S],
      [{ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S + 500],
      [{ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S - 10],
      [{ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S - 11],
      [{ failed: "HTTP 503" }, { body: FEEDS.coingecko }, NOW_S],
      [{ body: FEEDS.bitflow }, { failed: "throttled, HTTP 429" }, NOW_S],
      [{ body: {} }, { body: [] }, NOW_S],
    ];
    for (const [b, g, now] of cases) expect(engine.checkedPrices(b, g, now)).toEqual(scout.checkedPrices(b, g, now));
    expect(engineModule.PRICE_AGREEMENT_PCT).toBe(3);
    expect(scoutModule.PRICE_AGREEMENT_PCT).toBe(3);
    expect(engineModule.PRICE_CLOCK_ALLOWANCE_S).toBe(scoutModule.PRICE_CLOCK_ALLOWANCE_S);
  });
});

describe("a swap's minimum received", () => {
  const prices = (over: Record<string, number | null> = {}) => ({ sbtc: 48539, stx: 0.2187, usdcx: 0.999707, usdh: 0.987576, aeusdc: null, ststx: null, zest: null, leo: null, ...over });

  test("the class: each leg at its checked price; a dollar coin with none is taken at $1 and named; any other leg with none builds nothing", () => {
    const wrong: string[] = [];
    const coins = ["sbtc", "stx", "usdcx", "usdh", "aeusdc"];
    const decimals: Record<string, number> = { sbtc: 8, stx: 6, usdcx: 6, usdh: 8, aeusdc: 6 };
    const dollar = new Set(["usdcx", "usdh", "aeusdc"]);
    for (const input of coins) for (const output of coins) for (const missing of [null, ...coins]) {
      if (input === output) continue;
      const p = prices(missing ? { [missing]: null } : {});
      const one = 10 ** decimals[input];
      const got = engine.expectedSwapOutput(one, input, output, p);
      const checked = (c: string) => (p as Record<string, number | null>)[c];
      const price = (c: string) => checked(c) ?? (dollar.has(c) ? 1 : null);
      const pin = price(input), pout = price(output);
      const want = pin === null || pout === null ? 0 : Math.floor((pin as number) / (pout as number) * 10 ** decimals[output]);
      const tag = `${input} to ${output}, ${missing ?? "nothing"} unpriced`;
      if (got.units !== want) wrong.push(`${tag}: got ${got.units}, want ${want}`);
      const assumed = [input, output].filter((c) => checked(c) === null && dollar.has(c));
      if (want > 0 && JSON.stringify(got.assumed) !== JSON.stringify(assumed)) wrong.push(`${tag}: assumed ${got.assumed}, want ${assumed}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("a swap first deposit's minimum received", () => {
  const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
  /** 2,000 USDCx in the wallet, so 1,000 can be swapped. */
  const scoutWith = (prices: Record<string, number | null>) =>
    ({ wallet: W, balances: { usdcx: { amount: 2000, usd: 2000, atomic: "2000000000" } }, prices, positions: {} }) as never;
  type Instruction = { description: string; params: { functionName?: string; functionArgs?: any[]; postConditions?: Array<{ conditionCode: string; amount: string }> } };
  const swapIn = (protocol: string, p: Record<string, number | null>): Instruction => {
    const b = engine.buildDeployInstructions(protocol, 1_000_000_000, "usdcx", scoutWith(p));
    const swap = (b.instructions as Instruction[]).find((i) => i.params.functionName === "swap-simple-multi");
    if (!swap) throw new Error(`no swap built: ${JSON.stringify(b)}`);
    return swap;
  };
  const minOf = (swap: Instruction): number => Number(swap.params.functionArgs![0].value[0].value["min-received"].value);
  const base = { sbtc: 48539, stx: 0.2187, usdcx: 1, usdh: 0.9866, aeusdc: null };

  test("USDh checked at $0.9866: 1,000 USDCx must bring at least about 1,008.5 USDh, not 995", () => {
    const swap = swapIn("hermetica", base);
    expect(minOf(swap) / 1e8).toBeCloseTo(1008.51, 2);
    expect(swap.params.postConditions!.find((c) => c.conditionCode === "gte")!.amount).toBe(String(minOf(swap)));
    expect(swap.description).toMatch(/to min 1,?008\.5/);
    expect(swap.description).not.toMatch(/assumes/);
  });

  test("USDh checked at $0.80: the minimum follows the checked price, 1,243.75 USDh", () => {
    expect(minOf(swapIn("hermetica", { ...base, usdh: 0.8 })) / 1e8).toBeCloseTo(1243.75, 2);
  });

  test("no checked price for USDh: the minimum takes USDh at $1, and the swap says so in plain words", () => {
    const swap = swapIn("hermetica", { ...base, usdh: null });
    expect(minOf(swap) / 1e8).toBeCloseTo(995, 2);
    expect(swap.description).toContain("The minimum received assumes USDh at $1: there is no checked price for it this run.");
  });

  test("Granite: aeUSDC never has a checked price, so its minimum always says it assumes aeUSDC at $1", () => {
    const swap = swapIn("granite", base);
    expect(minOf(swap) / 1e6).toBeCloseTo(995, 2);
    expect(swap.description).toContain("The minimum received assumes aeUSDC at $1: there is no checked price for it this run.");
  });

  test("the class: the minimum is never above what the prices used imply less the slippage, and every $1 taken is said", () => {
    const wrong: string[] = [];
    for (const protocol of ["hermetica", "granite"]) for (const usdcx of [null, 0.95, 0.999707, 1, 1.02])
    for (const out of [null, 0.8, 0.9866, 1, 1.005]) {
      const outCoin = protocol === "hermetica" ? "usdh" : "aeusdc";
      const outDecimals = protocol === "hermetica" ? 8 : 6;
      const swap = swapIn(protocol, { ...base, usdcx, usdh: protocol === "hermetica" ? out : 0.9866, aeusdc: protocol === "granite" ? out : null });
      const pin = usdcx ?? 1, pout = out ?? 1;
      const ceiling = Math.floor(Math.floor(1000 * pin / pout * 10 ** outDecimals) * 0.995);
      const tag = `${protocol}, USDCx ${usdcx}, ${outCoin} ${out}`;
      if (minOf(swap) > ceiling) wrong.push(`${tag}: minimum ${minOf(swap)} above ${ceiling}`);
      if (minOf(swap) < ceiling - 1) wrong.push(`${tag}: minimum ${minOf(swap)} looser than ${ceiling}`);
      const said = (coin: string) => new RegExp(`assumes[^.]*${coin}[^.]* at \\$1`).test(swap.description);
      if ((usdcx === null) !== said("USDCx")) wrong.push(`${tag}: USDCx at $1 ${usdcx === null ? "not said" : "said with a checked price"}: "${swap.description}"`);
      const outName = protocol === "hermetica" ? "USDh" : "aeUSDC";
      if ((out === null) !== said(outName)) wrong.push(`${tag}: ${outName} at $1 ${out === null ? "not said" : "said with a checked price"}: "${swap.description}"`);
    }
    expect(wrong).toEqual([]);
  });

  test("an amount too small to set a minimum is refused as too small, never as a coin with no checked price", () => {
    const b = engine.buildDeployInstructions("granite", 1, "usdcx", scoutWith({ ...base, usdcx: 0.999707 }));
    const text = (b.instructions as Instruction[]).map((i) => i.description).join(" ");
    expect(text).not.toContain("no checked price");
    expect(text).toContain("Cannot swap USDCx → aeUSDC: this amount is too small to set a minimum received.");
    expect((b.instructions as Instruction[]).some((i) => i.params.functionName === "swap-simple-multi")).toBe(false);
  });

  test("the refusal names a coin with no checked price only when that coin truly has none and is not a dollar coin", () => {
    const p = { ...base, sbtc: null, usdh: null };
    expect(engine.swapFloorRefusal("sbtc", "usdh", p as never)).toContain("sBTC has no checked price this run");
    expect(engine.swapFloorRefusal("usdcx", "usdh", { ...p, usdcx: null } as never)).toContain("too small");
    expect(engine.swapFloorRefusal("stx", "sbtc", p as never)).toContain("sBTC has no checked price this run");
    expect(engine.swapFloorRefusal("stx", "sbtc", p as never)).not.toContain("STX has");
  });
});

describe("a HODLMM position is valued at checked prices, as the wallet is", () => {
  // The scan needs live hosts to run whole, so the one line that hands it these prices is pinned by its text.
  test("the scan prices HODLMM positions through these prices and nothing else", () => {
    const calls = ENGINE_SRC.split("\n").filter((l) => l.includes("priceHodlmmHoldings(") && !l.includes("export function"));
    expect(calls.map((l) => l.trim())).toEqual(["hodlmm.positions = priceHodlmmHoldings(hodlmm.positions, hodlmmValuePrices(checked));"]);
  });

  test("aeUSDC, which has one source and so no checked price, leaves a pool holding it unvalued, never pegged at $1", () => {
    const prices = engine.hodlmmValuePrices(checkedNow());
    expect(prices.aeusdc).toBeNull();
    const pool = { pool_id: 7, name: "aeUSDC-USDCx", in_range: true, active_bin: 500, user_bins: { min: 500, max: 500, count: 1 }, dlp_shares: "1",
      holdings: { token_x: "aeusdc", amount_x: 100, token_y: "usdcx", amount_y: 100 }, estimated_value_usd: null };
    const valued = engine.priceHodlmmHoldings({ has_position: true, pools: [pool], unread: [] }, prices);
    expect(valued.pools[0].estimated_value_usd).toBeNull();
  });

  test("every other coin a pool can hold is valued at its own checked price, or not at all", () => {
    const checked = checkedNow();
    const prices = engine.hodlmmValuePrices(checked);
    for (const coin of ["sbtc", "stx", "usdcx", "usdh", "ststx", "zest", "leo"]) expect(prices[coin], coin).toBe(checked.usd[coin]);
  });
});

describe("the write gate", () => {
  const guardianScout = (priced: boolean) => ({
    wallet: "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF", status: "ok",
    available: { balances: true, price_sbtc: priced, price_stx: priced, unavailable: [], unpriced: priced ? [] : ["sBTC: CoinGecko did not answer (throttled, HTTP 429)"] },
    balances: { sbtc: { amount: 1, usd: priced ? 48539 : null, atomic: "100000000" }, stx: { amount: 100, usd: priced ? 21.87 : null, atomic: "100000000" } },
    prices: priced ? { sbtc: 48539, stx: 0.2187 } : { sbtc: null, stx: null },
    positions: { zest: {}, hermetica: {}, granite: {}, hodlmm: { has_position: false, pools: [] } }, options: [],
  }) as never;
  const reads = {
    fetchPools: async () => null, poolsReadAt: () => Date.now(),
    readActiveBin: async () => ({ okay: false }), fetchBins: async () => ({}), fetchFeeRate: async () => 200,
  } as never;

  test("a withdrawal is never refused because a price feed did not answer: the gate says the prices were not checked", async () => {
    const g = await (engine.checkGuardian as Function)(guardianScout(false), { targetPoolId: null }, reads);
    expect(g.refusals.filter((r: string) => /price/i.test(r))).toEqual([]);
    expect(g.prices.ok).toBe(false);
    expect(g.prices.detail).toMatch(/sBTC/);
  });

  test("with the prices checked, the gate says so", async () => {
    const g = await (engine.checkGuardian as Function)(guardianScout(true), { targetPoolId: null }, reads);
    expect(g.prices.ok).toBe(true);
    expect(engine.pricesGateRow(g.prices)).toBe("| Prices | PASS | sBTC and STX prices checked: two live sources agree |");
  });

  test("with a price missing, the safety table says it as information, never as a failed gate", async () => {
    const g = await (engine.checkGuardian as Function)(guardianScout(false), { targetPoolId: null }, reads);
    const row: string = engine.pricesGateRow(g.prices);
    expect(row).toMatch(/^\| Prices \| NOTE \| No checked price for sBTC or STX this run/);
    expect(row).not.toMatch(/FAIL/);
  });
});

describe("the headline when rates could not be read", () => {
  test("each rate that could not be read is named by the options read, and none when every one was read", async () => {
    const original = globalThis.fetch;
    const read = engine.walletRead({ stx: { balance: "0", locked: "0" }, fungible_tokens: {} }, checkedNow());
    const herm = (apy: number | null) => ({ has_position: false, detail: "", susdh_balance: 0, exchange_rate: apy === null ? null : 1.28, apy_estimate_pct: apy, cooldown_seconds: null, staking_enabled: true });
    try {
      // Bitflow's pool list does not answer, and no protocol rate was read.
      globalThis.fetch = (async () => new Response("gone", { status: 404 })) as unknown as typeof fetch;
      const none = await engine.getYieldOptions(read.balances, read.prices,
        { has_position: false, detail: "", accepted_token: "aeUSDC", supply_apy_pct: 0, supply_rate_read: false }, herm(null),
        { has_position: false, state: "none", detail: "" });
      expect(none.ratesUnread).toEqual(["Zest sBTC rate", "Hermetica staking yield", "Granite supply rate", "HODLMM pool rates"]);
      // Every rate read.
      globalThis.fetch = (async () => Response.json({ data: [{ poolId: "dlmm_1", apr24h: 12, tvlUsd: 100000, volumeUsd1d: 50000 }] })) as unknown as typeof fetch;
      const all = await engine.getYieldOptions(read.balances, read.prices,
        { has_position: false, detail: "", accepted_token: "aeUSDC", supply_apy_pct: 3, supply_rate_read: true }, herm(5),
        { has_position: false, state: "none", detail: "", supply_apy_pct: 4, utilization_pct: 50 });
      expect(all.ratesUnread).toEqual([]);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("with no option and a rate unread, the out-of-range warning is kept and the unread rate is said", () => {
    const h = engine.scanHeadline({
      options: [], walletUsd: 77.93, idleCapital: 77.93, outOfRange: ["sBTC-USDCx-10bps"],
      ratesUnread: ["Zest sBTC rate", "HODLMM pool rates"], balancesAvailable: true, unavailable: [], unpriced: [],
    });
    expect(h.recommendation).toMatch(/OUT OF RANGE \(sBTC-USDCx-10bps\)/);
    expect(h.recommendation).toMatch(/could not be read this run \(Zest sBTC rate, HODLMM pool rates\)/);
  });

  test("with no option ranked and rates unread, the person is told it is not a finding that nothing pays, never 'from the rates that were read'", () => {
    const h = engine.scanHeadline({
      options: [], walletUsd: 77.93, idleCapital: 77.93, outOfRange: [],
      ratesUnread: ["Zest sBTC rate", "Hermetica staking yield", "Granite supply rate", "HODLMM pool rates"],
      balancesAvailable: true, unavailable: [], unpriced: [],
    });
    expect(h.recommendation).toMatch(/could not be read this run: Zest sBTC rate, Hermetica staking yield, Granite supply rate, HODLMM pool rates/);
    expect(h.recommendation).toMatch(/not a finding that nothing pays/);
    expect(h.recommendation).not.toMatch(/rates that were read/);
    expect(h.opportunity_cost_daily_usd).toBeNull();
  });

  test("the class: every mix gives a sentence true for that mix", () => {
    const wrong: string[] = [];
    const option = { tier: "deploy_now", protocol: "Zest", pool: "sBTC Supply (v2)", token_needed: "sBTC", apy_pct: 4, daily_usd: 0.01, monthly_usd: 0.3, gas_to_enter_stx: 0.03, swap_cost_note: null, note: "", ytg_ratio: 0, ytg_profitable: false, sides: "single" };
    for (const rates of [[], ["Zest sBTC rate"]]) for (const out of [[], ["sBTC-USDCx-10bps"]]) for (const options of [[], [option]]) for (const walletUsd of [0, 77.93, null]) {
      const tag = `rates unread ${rates.length}, out of range ${out.length}, options ${options.length}, wallet ${walletUsd}`;
      const said: string = engine.scanHeadline({ options, walletUsd, idleCapital: walletUsd, outOfRange: out, ratesUnread: rates, balancesAvailable: true, unavailable: [], unpriced: [] }).recommendation;
      if (out.length > 0 && !/OUT OF RANGE/.test(said)) wrong.push(`${tag}: warning dropped: "${said}"`);
      if (rates.length > 0 && !/could not be read/.test(said)) wrong.push(`${tag}: unread rate not said: "${said}"`);
      if (rates.length > 0 && /No yield opportunities available/.test(said)) wrong.push(`${tag}: "${said}"`);
      if (rates.length > 0 && options.length === 0 && /rates that were read/.test(said)) wrong.push(`${tag}: speaks of rates read with nothing ranked: "${said}"`);
    }
    expect(wrong).toEqual([]);
  });
});
