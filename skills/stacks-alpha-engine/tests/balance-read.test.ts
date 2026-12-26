/**
 * A wallet balance or a price that could not be read is said to be unread: never passed on as 0, never sized from.
 *
 * Run: bun test skills/stacks-alpha-engine/tests/balance-read.test.ts
 *
 * Plain version: the engine already said "unknown" in its report when Hiro's balance read failed, but the JSON it
 * hands on (what MB reads) still carried 0 for every coin, every option was sized from those zeros, and a balance
 * answer in a shape the engine does not read (an empty body, a renamed field) passed as a clean read of an empty
 * wallet. A price that did not come back was passed on as a price of 0, a held coin as worth $0, options were sized
 * from that $0, and with no STX price every option's yield to gas ratio was worked out against a gas cost of $0. Now
 * an unread balance is null in what is handed on and the run is degraded; a coin with no checked price keeps its
 * amount, its dollar figures are null and named, and nothing is sized from it.
 *
 * The class drives the pure wallet read through every answer the balance read can give and every coin left without a
 * checked price; two command line scans check the same end to end, through a stub for the Stacks reads (Bitflow and
 * CoinGecko stay the real hosts).
 */
import { describe, expect, test } from "bun:test";
import * as engineModule from "../stacks-alpha-engine.ts";

const engine = engineModule as unknown as Record<string, Function>;
const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const ENGINE = new URL("../stacks-alpha-engine.ts", import.meta.url).pathname;
const T = {
  sbtc: "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token::sbtc-token",
  usdcx: "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx::usdcx-token",
  aeusdc: "SP3Y2ZSH8P7D50B0VBTSX11S7XSG24M1VB9YFQA4K.token-aeusdc::aeUSDC",
  usdh: "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG.usdh-token-v1::usdh",
  susdh: "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG.susdh-token-v1::susdh",
  ststx: "SP4SZE494VC2YC5JYG7AYFQ44F5Q4PYV7DVMDPBG.ststx-token::ststx",
  zest: "SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7.zest-token::zest",
  leo: "SP1AY6K3PQV5MRT6R4S671NWW2FRVPKM0BR162CT6.leo-token::leo",
};
const COINS = ["sbtc", "stx", "usdcx", "usdh", "susdh", "aeusdc", "ststx", "zest", "leo"] as const;
const PRICED = ["sbtc", "stx", "usdcx", "usdh", "ststx", "zest", "leo"] as const;

/** A clean answer holding some of every coin, 10 of the 40 STX locked. */
const GOOD_BAL = {
  stx: { balance: "40000000", locked: "10000000" },
  fungible_tokens: {
    [T.sbtc]: { balance: "250000" }, [T.usdcx]: { balance: "5000000" }, [T.aeusdc]: { balance: "3000000" },
    [T.usdh]: { balance: "400000000" }, [T.susdh]: { balance: "100000000" }, [T.ststx]: { balance: "2500000" },
    [T.zest]: { balance: "7000000" }, [T.leo]: { balance: "123456789" },
  },
};
/** Checked prices with every coin priced, less the one dropped, which carries the reason given. */
const ALL = { sbtc: 48539, stx: 0.218683, usdcx: 0.999707, usdh: 0.987576, ststx: 0.261578, zest: 0.0905, leo: 0.0001 };
const checked = (drop?: string, why = "CoinGecko did not answer (throttled, HTTP 429)") => ({
  usd: { ...ALL, ...(drop ? { [drop]: null } : {}) },
  unread: drop ? { [drop]: why } : {},
  sources: Object.keys(ALL).filter((c) => c !== drop).map((c) => `checked-price-${c}`),
});
const GOOD_PRICES = checked();

const BAL_BROKEN: Array<[string, unknown]> = [
  ["the read failed (HTTP error, timeout or dropped connection)", null],
  ["an empty body", {}],
  ["no STX object", { fungible_tokens: {} }],
  ["STX with no balance", { stx: { locked: "0" }, fungible_tokens: {} }],
  ["STX balance not a number", { stx: { balance: "abc", locked: "0" }, fungible_tokens: {} }],
  ["STX balance negative", { stx: { balance: "-5", locked: "0" }, fungible_tokens: {} }],
  ["STX balance a decimal", { stx: { balance: "1.5", locked: "0" }, fungible_tokens: {} }],
  ["STX balance sent as a JSON number", { stx: { balance: 40000000, locked: "0" }, fungible_tokens: {} }],
  ["no locked figure", { stx: { balance: "40000000" }, fungible_tokens: {} }],
  ["locked figure not a number", { stx: { balance: "40000000", locked: "x" }, fungible_tokens: {} }],
  ["no token map", { stx: { balance: "40000000", locked: "0" } }],
  ["token map null", { stx: { balance: "40000000", locked: "0" }, fungible_tokens: null }],
  ["token map a list", { stx: { balance: "40000000", locked: "0" }, fungible_tokens: [] }],
  ["a held token with no balance", { stx: { balance: "40000000", locked: "0" }, fungible_tokens: { [T.sbtc]: {} } }],
  ["a held token balance not a number", { stx: { balance: "40000000", locked: "0" }, fungible_tokens: { [T.leo]: { balance: "five" } } }],
  ["a list body", []],
  ["a string body", "rate limited"],
];

/** The reasons a coin is left without a checked price, as the price check words them. */
const UNCHECKED = [
  "CoinGecko did not answer (throttled, HTTP 429)",
  "Bitflow's pool list did not answer (HTTP 503)",
  "Bitflow ($0.18323703) and CoinGecko ($0.090512) are 102.4% apart, not under 3%",
  "CoinGecko's price was published 900 seconds ago, more than 180",
];

/** A scan built from one wallet read, as the engine would hand it on. */
const scanFrom = (read: Record<string, unknown>, options: unknown[] = []) => ({
  status: "degraded", wallet: W, available: read.available, balances: read.balances, prices: read.prices,
  positions: {}, options, best_move: { recommendation: "", idle_capital_usd: null, opportunity_cost_daily_usd: null },
  break_prices: { hodlmm_range_exit_low_usd: null, hodlmm_range_exit_high_usd: null, hodlmm_range_exit_pool: null, hodlmm_range_exit_unread: null, current_sbtc_price_usd: read.prices && (read.prices as Record<string, unknown>).sbtc },
  data_sources: [],
});
const ZEST = { has_position: false, state: "none", detail: "", supply_apy_pct: 4, utilization_pct: 50, other_rates: { STX: { supply_apy_pct: 3, utilization_pct: 40 }, USDCx: { supply_apy_pct: 5, utilization_pct: 60 } } };

describe("what MB is handed when the balance read fails", () => {
  test("a wallet whose balance read failed is never passed on as holding 0 of anything", () => {
    expect(typeof engine.walletRead).toBe("function");
    expect(typeof engine.publishScan).toBe("function");
    const read = engine.walletRead(null, GOOD_PRICES);
    expect(read.available.balances).toBe(false);
    const out = engine.publishScan(scanFrom(read));
    for (const k of COINS) expect(out.balances[k]).toMatchObject({ amount: null, usd: null, atomic: null });
    // Nothing sized from it is handed on either, whatever reached the projection.
    const sized = engine.publishScan(scanFrom(read, [{ tier: "acquire_to_unlock", protocol: "Zest", pool: "sBTC Supply (v2)", token_needed: "sBTC", note: "Takes sBTC: none free in the wallet." }]));
    expect(sized.options).toEqual([]);
  });

  test("a wallet that really holds nothing is still handed on as 0, because that zero was read", () => {
    const read = engine.walletRead({ stx: { balance: "0", locked: "0" }, fungible_tokens: {} }, GOOD_PRICES);
    expect(read.available.balances).toBe(true);
    const out = engine.publishScan(scanFrom(read));
    for (const k of COINS) expect(out.balances[k]).toMatchObject({ amount: 0, usd: 0, atomic: "0" });
  });
});

describe("the class: every answer the balance and price reads can give", () => {
  test("a broken balance answer is unread: every coin null in what is handed on, the run degraded", () => {
    const wrong: string[] = [];
    for (const [name, body] of BAL_BROKEN) {
      const read = engine.walletRead(body, GOOD_PRICES);
      if (read.available.balances !== false) wrong.push(`${name}: called read`);
      if (read.fungibleTokens !== null) wrong.push(`${name}: token map handed on`);
      const out = engine.publishScan(scanFrom(read));
      for (const k of COINS) {
        const b = out.balances[k];
        if (b.amount !== null || b.usd !== null || b.atomic !== null) wrong.push(`${name}: ${k} handed on as ${JSON.stringify(b)}`);
      }
      const status = engine.scanStatus({ balancesAvailable: read.available.balances, zest: ZEST, sourceCount: 10, hodlmm: { has_position: false, pools: [], unread: [] } });
      if (status !== "degraded") wrong.push(`${name}: run ${status}`);
    }
    expect(wrong).toEqual([]);
  });

  test("a held coin with no checked price has no dollars, is named with the reason, sizes nothing, and leaves the run ok", () => {
    const wrong: string[] = [];
    for (const coin of PRICED) for (const name of UNCHECKED) {
      const tag = `${coin} price: ${name}`;
      const read = engine.walletRead(GOOD_BAL, checked(coin, name));
      if (!read.available.unpriced.some((u: string) => u.endsWith(`: ${name}`))) wrong.push(`${tag}: not named in ${JSON.stringify(read.available.unpriced)}`);
      if (read.available[`price_${coin}`] !== false) wrong.push(`${tag}: called read`);
      if (read.prices[coin] !== null) wrong.push(`${tag}: price ${read.prices[coin]}`);
      if (read.balances[coin].usd !== null) wrong.push(`${tag}: dollars ${read.balances[coin].usd}`);
      if (!(read.balances[coin].amount > 0)) wrong.push(`${tag}: the amount, which was read, was dropped`);
      const out = engine.publishScan(scanFrom(read));
      if (out.prices[coin] !== null || out.balances[coin].usd !== null) wrong.push(`${tag}: handed on as price ${out.prices[coin]}, dollars ${out.balances[coin].usd}`);
      if (coin === "sbtc" && out.break_prices.current_sbtc_price_usd !== null) wrong.push(`${tag}: current sBTC price ${out.break_prices.current_sbtc_price_usd}`);
      // Sized from that coin: its Zest row and a HODLMM pool holding it.
      if (coin === "sbtc" || coin === "stx") {
        const row = engine.zestYieldOptions(read.balances, ZEST).find((o: { token_needed: string }) => o.token_needed.toLowerCase() === coin);
        if (!row || row.daily_usd !== null || row.monthly_usd !== null) wrong.push(`${tag}: Zest row sized at ${row?.daily_usd}`);
      }
      const b = read.balances[coin];
      const sized = engine.sizeHodlmmOption(b.usd, read.balances.usdcx.usd, null, coin, "USDCx", b.amount, read.balances.usdcx.amount);
      if (sized.capUsd !== null) wrong.push(`${tag}: HODLMM sized at $${sized.capUsd}`);
      // Holding only that side, and holding neither side of a pool while holding that coin.
      const oneSide = engine.sizeHodlmmOption(b.usd, 0, null, coin, "USDCx", b.amount, 0);
      if (oneSide.capUsd !== null || oneSide.tier !== "swap_first") wrong.push(`${tag}: one side sized at $${oneSide.capUsd} (${oneSide.tier})`);
      const total = engine.sumUsd(read.balances, ["sbtc", "stx", "usdcx", "usdh", "aeusdc", "ststx", "zest", "leo"]);
      const neither = engine.sizeHodlmmOption(0, 0, total, "aeUSDC", "USDh", 0, 0);
      if (total !== null || neither.capUsd !== null || neither.tier !== "swap_first") wrong.push(`${tag}: neither side sized at $${neither.capUsd} (${neither.tier}) from a total of ${total}`);
      // The amounts and positions were read; only dollar figures are missing, and they are named.
      const status = engine.scanStatus({ balancesAvailable: true, zest: ZEST, sourceCount: 10, hodlmm: { has_position: false, pools: [], unread: [] } });
      if (status !== "ok") wrong.push(`${tag}: run ${status}`);
    }
    expect(wrong).toEqual([]);
  });

  test("with no STX price, no option's yield to gas ratio is worked out against a gas cost of $0", () => {
    expect(typeof engine.applyYtg).toBe("function");
    const opts = [
      { tier: "deploy_now", apy_pct: 10, daily_usd: 1, monthly_usd: 30, gas_to_enter_stx: 0.05, ytg_ratio: 0, ytg_profitable: false },
      { tier: "deploy_now", apy_pct: 10, daily_usd: null, monthly_usd: null, gas_to_enter_stx: 0.05, ytg_ratio: 0, ytg_profitable: false },
    ];
    engine.applyYtg(opts, null);
    for (const o of opts) expect(o).toMatchObject({ ytg_ratio: null, ytg_profitable: null });
    const priced = [{ ...opts[0] }, { ...opts[1] }];
    engine.applyYtg(priced, 0.208);
    expect(priced[0].ytg_ratio).toBeGreaterThan(0);
    expect(priced[1]).toMatchObject({ ytg_ratio: null, ytg_profitable: null });
  });

  test("a figure that could not be priced is said to be unknown wherever a person reads it, never $0 or $null", () => {
    const opt = { sides: "single", tier: "deploy_now", protocol: "Zest", pool: "sBTC Supply (v2)", token_needed: "sBTC", apy_pct: 4, daily_usd: null, monthly_usd: null, gas_to_enter_stx: 0.03, swap_cost_note: null, note: "", ytg_ratio: null, ytg_profitable: null };
    const said = [
      engine.verdictLine(opt, null),
      engine.verdictLine({ ...opt, tier: "swap_first" }, null),
      engine.verdictLine({ ...opt, tier: "swap_first", sides: "one", token_needed: "sBTC/USDCx" }, null),
      engine.dollarsOrUnknown(null), engine.ytgCell(opt),
    ];
    for (const line of said) expect(line).not.toMatch(/\$0\b|\$null|null|NaN/);
    expect(engine.verdictLine(opt, null)).toMatch(/unknown/);
    expect(engine.dollarsOrUnknown(null)).toBe("unknown");
    expect(engine.ytgCell(opt)).toBe("unknown");
    expect(engine.dollarsOrUnknown(0.0123)).toBe("$0.0123");
    expect(engine.ytgCell({ ...opt, ytg_ratio: 1.5, ytg_profitable: false })).toBe("**1.5x**");
  });

  test("a deposit of a coin with no price is previewed with its dollar figures unknown, never as earning $0", () => {
    expect(typeof engine.deployEconomics).toBe("function");
    const opt = { apy_pct: 20, gas_to_enter_stx: 0.05, ytg_ratio: null };
    for (const coin of PRICED) for (const name of UNCHECKED) {
      const read = engine.walletRead(GOOD_BAL, checked(coin, name));
      const e = engine.deployEconomics(read.prices, coin, 1_000_000, opt);
      expect(e, `${coin} price ${name}`).toMatchObject({ amount_usd: null, yield_7d_usd: null, yield_30d_usd: null });
      expect(e.note, `${coin} price ${name}`).toMatch(/could not be valued/);
      expect(e.note).not.toMatch(/\$0\b|\$null|NaN/);
    }
    const priced = engine.deployEconomics(engine.walletRead(GOOD_BAL, GOOD_PRICES).prices, "stx", 10_000_000, opt);
    // 10 STX at the checked price as handed on, 0.2187.
    expect(priced.amount_usd).toBeCloseTo(2.187, 6);
    expect(priced.yield_7d_usd).toBeGreaterThan(0);
  });

  test("a read that did not come back is never listed as a source the run used", () => {
    const wrong: string[] = [];
    for (const [name, body] of BAL_BROKEN) {
      if (engine.walletRead(body, GOOD_PRICES).sources.includes("hiro-balances")) wrong.push(`balances ${name}`);
    }
    for (const coin of PRICED) for (const name of UNCHECKED) {
      if (engine.walletRead(GOOD_BAL, checked(coin, name)).sources.includes(`checked-price-${coin}`)) wrong.push(`${coin} price ${name}`);
    }
    // The balances and each of the seven checked prices.
    expect(engine.walletRead(GOOD_BAL, GOOD_PRICES).sources.length).toBe(8);
    expect(wrong).toEqual([]);
  });
});

describe("the engine and zbg-yield-scout read balances and prices by the same rule", () => {
  // Each skill is installed on its own, so the reader is a copy in each. Both are run over the same answers.
  const TOKENS_READ = Object.values(T).map(k => k.split("::")[0]);
  const shape = (h: { stx: bigint; locked: bigint; tokens: Record<string, unknown> } | null) =>
    h === null ? null : { stx: h.stx.toString(), locked: h.locked.toString(), tokens: Object.keys(h.tokens).sort() };

  test("every balance answer is read alike: the same clean answers, the same unread ones", async () => {
    const scout = (await import("../../zbg-yield-scout/zbg-yield-scout.ts")) as unknown as Record<string, Function>;
    const answers: Array<[string, unknown]> = [["a clean answer", GOOD_BAL], ["an empty wallet", { stx: { balance: "0", locked: "0" }, fungible_tokens: {} }], ...BAL_BROKEN];
    const wrong: string[] = [];
    for (const [name, body] of answers) {
      const e = shape(engine.readHiroBalances(body, TOKENS_READ));
      const s = shape(scout.readHiroBalances(body, TOKENS_READ));
      if (JSON.stringify(e) !== JSON.stringify(s)) wrong.push(`${name}: engine ${JSON.stringify(e)}, scout ${JSON.stringify(s)}`);
    }
    expect(wrong).toEqual([]);
  });

  test("the same checked prices value sBTC, STX and USDCx alike in both skills", async () => {
    const scout = (await import("../../zbg-yield-scout/zbg-yield-scout.ts")) as unknown as Record<string, Function>;
    const wrong: string[] = [];
    for (const drop of [undefined, ...PRICED]) for (const body of [GOOD_BAL, { stx: { balance: "0", locked: "0" }, fungible_tokens: {} }, null]) {
      const prices = checked(drop);
      const e = engine.walletRead(body, prices), s = scout.walletFrom(body, prices);
      for (const k of ["sbtc", "stx", "usdcx"] as const) {
        const ev = engine.publishScan(scanFrom(e)).balances[k].usd, sv = s.balances[k].usd;
        if (ev !== sv) wrong.push(`${drop ?? "all priced"}, ${body === null ? "unread" : "read"}: ${k} engine ${ev}, scout ${sv}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

/** A command line scan with the balance endpoint answering `balances`, every contract read answering u0. */
async function scanWith(balances: () => Response) {
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith(`/address/${W}/balances`)) return balances();
      if (u.pathname.endsWith("/state-v1/get-user-position")) return Response.json({ okay: true, result: "0x09" });
      if (u.pathname.includes("/call-read/")) return Response.json({ okay: true, result: "0x0701" + "0".repeat(32) });
      return Response.json({});
    },
  });
  try {
    const p = Bun.spawn(["bun", "run", ENGINE, "scan", "--wallet", W], { env: { ...process.env, HIRO_API: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
    const j = JSON.parse(await new Response(p.stdout).text());
    await p.exited;
    return j;
  } finally {
    server.stop(true);
  }
}

describe("the scan as a whole", () => {
  for (const [name, answer] of [
    ["the balance endpoint answers 500", () => new Response("down", { status: 500 })],
    ["the balance endpoint answers 200 with an empty body", () => Response.json({})],
  ] as const) {
    test(`when ${name}, the scan hands on no balance as 0, sizes no option, and says the balances could not be read`, async () => {
      const j = await scanWith(answer);
      expect(j.scout.status).toBe("degraded");
      for (const k of COINS) expect(j.scout.balances[k]).toMatchObject({ amount: null, usd: null, atomic: null });
      expect(j.scout.options).toEqual([]);
      expect(j.scout.best_move.idle_capital_usd).toBeNull();
      expect(j.scout.best_move.recommendation).toMatch(/Could not read your wallet balances/);
      expect(j.rendered_report).toMatch(/\| sBTC +\| unknown/);
      // No option table at all: each would be sized from amounts nobody read ("none free in the wallet" to a wallet that may hold it).
      expect(j.rendered_report).not.toMatch(/### With what you already hold|### Needs a swap from what you hold|### Needs a coin that is not free in your wallet|free in the wallet|### You can deploy now|### Swap first|### Acquire to unlock|Need sBTC/);
    }, 120_000);
  }
});
