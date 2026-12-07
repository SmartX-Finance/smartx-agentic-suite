/**
 * A dollar price is shown only when two live sources agree on it, and a missing price never fails the run.
 *
 * Run: bun test skills/zbg-yield-scout/tests/price-check.test.ts
 *
 * Plain version: the scout priced sBTC and STX from Tenero. On 7 December 2026 Tenero's token feed was dead: every
 * current price read 0, and the scout then took Tenero's `price_usd`, which was frozen about 57% above the market
 * (sBTC $76,302 against about $48,540). Every sBTC and STX holding was shown at about 1.6 times its value. Now a
 * price is used only when Bitflow's pool list and CoinGecko agree within 3%; otherwise the coin has no dollar figure
 * and the reason is said. A missing price no longer marks the run degraded: SmartX totals positions with its own
 * checked prices and needs the positions read to finish.
 *
 * The answers are the three feeds read in the same second on 7 December 2026 (fixture beside this file).
 */
import { describe, expect, test } from "bun:test";
import * as scoutModule from "../zbg-yield-scout.ts";

const api = scoutModule as unknown as Record<string, Function> & Record<string, unknown>;
const FEEDS = await Bun.file(new URL("./fixtures/price-feeds-2026-12-07.json", import.meta.url).pathname).json();
const NOW_S: number = FEEDS.read_at;
const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const SBTC = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";
/** A clean balance answer: 0.0025 sBTC, 40 STX, 5 USDCx. */
const BAL = {
  stx: { balance: "40000000", locked: "0" },
  fungible_tokens: { [`${SBTC}::sbtc-token`]: { balance: "250000" }, "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx::usdcx-token": { balance: "5000000" } },
};
const NONE = {
  zest: { has_position: false, state: "none", detail: "", holdings: [], debt: [] },
  granite: { has_position: false, state: "none", detail: "" },
  hodlmm: { has_position: false, pools: [], unread: [] },
};
const RANKING = { protocols: ["Zest", "Granite", "HODLMM"], out_of: 3, not_read: [] };

type Answer = { status?: number; body?: unknown; throws?: boolean };
/**
 * Stands in for the network: Hiro's balance answer, Bitflow's pool list and CoinGecko's price answer as given, and
 * Tenero's frozen answer if anything asks for it. Records every URL asked for.
 */
function network(over: { bitflow?: Answer; coingecko?: Answer } = {}) {
  const asked: string[] = [];
  const original = globalThis.fetch;
  const reply = (a: Answer) => {
    if (a.throws) throw new Error("socket hang up");
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  };
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("/extended/v1/address/")) return reply({ body: BAL });
    if (url.includes("bitflowapis.finance/api/app/v1/pools")) return reply(over.bitflow ?? { body: FEEDS.bitflow });
    if (url.includes("api.coingecko.com")) {
      // Published a few seconds before now, as CoinGecko's were on the morning they were read.
      const fresh = Object.fromEntries(Object.entries(FEEDS.coingecko as Record<string, { usd: number }>).map(([id, v]) => [id, { ...v, last_updated_at: Math.floor(Date.now() / 1000) - 10 }]));
      return reply(over.coingecko ?? { body: fresh });
    }
    if (url.includes("tenero.io")) return reply({ body: FEEDS.tenero_sbtc });
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = original; } };
}

async function walletWith(over: { bitflow?: Answer; coingecko?: Answer } = {}) {
  const net = network(over);
  try {
    return { read: await api.getWalletBalances(W), asked: net.asked };
  } finally {
    net.restore();
  }
}

describe("what a person is shown for their sBTC and STX", () => {
  test("the frozen Tenero price never reaches a person: sBTC is valued at the price both live sources agree on", async () => {
    const { read, asked } = await walletWith();
    expect(asked.some((u) => u.includes("tenero.io"))).toBe(false);
    // 0.0025 sBTC at CoinGecko's $48,539, which Bitflow's $48,547 agrees with. Never at Tenero's $76,302.
    expect(read.balances.sbtc.usd).toBe(121.35);
    expect(read.balances.sbtc.usd).not.toBe(190.76);
    expect(read.prices.sbtc).toBe(48539);
    expect(read.balances.stx.usd).toBe(8.75);
    expect(read.balances.usdcx.usd).toBe(5);
  });

  test("a coin whose two sources disagree has no dollar value, and the reason names both figures", async () => {
    const shifted = structuredClone(FEEDS.bitflow);
    for (const p of shifted.data) for (const side of ["tokenX", "tokenY"]) if (p.tokens[side].contract === SBTC) p.tokens[side].priceUsd = 52000;
    const { read } = await walletWith({ bitflow: { body: shifted } });
    expect(read.prices.sbtc).toBeNull();
    expect(read.balances.sbtc).toMatchObject({ amount: 0.0025, usd: null });
    expect(read.checked.unread.sbtc).toMatch(/Bitflow \(\$52000\) and CoinGecko \(\$48539\) are 7\.1% apart/);
    // The coins the two sources agree on are still priced.
    expect(read.balances.stx.usd).toBe(8.75);
  });

  test("when CoinGecko throttles, it is asked once, no coin is priced, the reason is said, and the run is not degraded", async () => {
    const { read, asked } = await walletWith({ coingecko: { status: 429, body: { status: { error_code: 429, error_message: "You've exceeded the Rate Limit." } } } });
    expect(asked.filter((u) => u.includes("api.coingecko.com")).length).toBe(1);
    for (const k of ["sbtc", "stx", "usdcx"]) {
      expect(read.prices[k]).toBeNull();
      expect(read.balances[k].usd).toBeNull();
      expect(read.balances[k].amount).not.toBeNull();
    }
    expect(read.checked.unread.sbtc).toBe("CoinGecko did not answer (throttled, HTTP 429)");
    expect(api.scoutStatus(10, NONE.zest, RANKING, NONE.hodlmm, NONE.granite, { balances: read.balances_read })).toBe("ok");
  });

  test("ZEST, which Bitflow prices at Tenero's frozen figure, has no price: the two sources are about 102% apart", () => {
    const c = api.checkedPrices({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);
    expect(c.usd.zest).toBeNull();
    expect(c.unread.zest).toMatch(/102\.4% apart/);
    expect(c.usd).toMatchObject({ sbtc: 48539, stx: 0.218683, usdcx: 0.999707, usdh: 0.987576, ststx: 0.261578, leo: 4.392e-5 });
  });
});

describe("a HODLMM position is valued at checked prices, as the wallet is", () => {
  // The scan needs live hosts to run whole, so the one line that hands it these prices is pinned by its text.
  test("the scan prices HODLMM positions through these prices and nothing else", async () => {
    const src = await Bun.file(new URL("../zbg-yield-scout.ts", import.meta.url).pathname).text();
    const calls = src.split("\n").filter((l) => l.includes("priceHodlmmHoldings(") && !l.includes("export function"));
    expect(calls.map((l) => l.trim())).toEqual(["hodlmmResult.positions = priceHodlmmHoldings(hodlmmResult.positions, hodlmmValuePrices({ prices, checked }));"]);
  });

  const pool = (tokenY: string, amountY: number) => ({
    pool_id: 1, name: `sBTC-${tokenY}`, in_range: true, active_bin: 520, user_bins: { min: 518, max: 522, count: 5 }, dlp_shares: "1",
    holdings: { token_x: "sbtc", amount_x: 0.001, token_y: tokenY, amount_y: amountY }, estimated_value_usd: null,
  });
  const positions = (p: unknown) => ({ has_position: true, pools: [p], unread: [] }) as never;
  // USDCx moved off a dollar: both sources agree on 0.95, so a pool holding USDCx is worth 0.95 a coin, not 1.
  const offPeg = () => {
    const coingecko = structuredClone(FEEDS.coingecko);
    coingecko["usdcx-stacks"].usd = 0.95;
    const bitflow = structuredClone(FEEDS.bitflow);
    for (const pool of bitflow.data) for (const side of ["tokenX", "tokenY"]) {
      if (pool.tokens?.[side]?.contract === "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx") pool.tokens[side].priceUsd = 0.95;
    }
    return api.checkedPrices({ body: bitflow }, { body: coingecko }, NOW_S);
  };

  test("USDCx in a pool is valued at its checked price, never pegged at $1", () => {
    const checked = offPeg();
    expect(checked.usd.usdcx).toBe(0.95);
    const read = api.walletFrom(BAL, checked);
    const valued = api.priceHodlmmHoldings(positions(pool("usdcx", 100)), api.hodlmmValuePrices(read));
    expect(valued.pools[0].estimated_value_usd).toBe(Math.round((0.001 * read.prices.sbtc + 100 * 0.95) * 100) / 100);
  });

  test("aeUSDC in a pool, which has one source and so no checked price, leaves the pool unvalued, never pegged at $1", () => {
    const read = api.walletFrom(BAL, api.checkedPrices({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S));
    const prices = api.hodlmmValuePrices(read);
    expect(prices.aeusdc).toBeNull();
    const valued = api.priceHodlmmHoldings(positions(pool("aeusdc", 100)), prices);
    expect(valued.pools[0].estimated_value_usd).toBeNull();
  });

  test("every coin a pool can hold is valued at its own checked price or not at all", () => {
    const checked = api.checkedPrices({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);
    const prices = api.hodlmmValuePrices(api.walletFrom(BAL, checked));
    for (const coin of ["usdcx", "usdh", "ststx", "zest", "leo"]) expect(prices[coin], coin).toBe(checked.usd[coin]);
    expect(prices.aeusdc).toBeNull();
  });
});

describe("the class: every answer either source can give", () => {
  test("a price is used exactly when both are positive and finite, CoinGecko's is at most 180s old and at most 10s ahead of this clock, and they are under 3% apart", () => {
    const wrong: string[] = [];
    const figures: unknown[] = [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "100", 100];
    const ages = [-181, -180, -11, -10.5, -10, -9, 0, 179, 180, 180.5, 181, Number.NaN];
    const aparts = [0, 1, 2.99, 3, 3.01, 50];
    for (const b of figures) for (const age of ages) for (const pct of aparts) for (const g of figures) {
      const gecko = typeof g === "number" ? g * (1 + pct / 100) : g;
      const at = NOW_S - age;
      const r = api.agreedPrice(b, gecko === undefined ? undefined : { usd: gecko, at }, NOW_S);
      const usable = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
      const apart = usable(b) && usable(gecko) ? Math.abs((b as number) - (gecko as number)) / Math.min(b as number, gecko as number) * 100 : NaN;
      // A publish time a little ahead of this clock is clock drift; minutes ahead is not a time to trust.
      const expected = usable(b) && usable(gecko) && age >= -10 && age <= 180 && apart < 3;
      const tag = `bitflow ${String(b)}, coingecko ${String(gecko)} at age ${age}`;
      if (expected && r.usd !== gecko) wrong.push(`${tag}: refused (${r.why})`);
      if (!expected && r.usd !== null) wrong.push(`${tag}: priced at ${r.usd}`);
      if (!expected && !(typeof r.why === "string" && r.why.length > 0)) wrong.push(`${tag}: no reason`);
    }
    expect(wrong).toEqual([]);
  });

  test("Bitflow's list: a coin it lists without a usable price, or at two prices, has no Bitflow figure", () => {
    const pool = (x: unknown, y: unknown = { contract: "Y", priceUsd: 1 }) => ({ poolId: "p", tokens: { tokenX: x, tokenY: y } });
    const shapes: Array<[string, unknown, number | undefined]> = [
      ["a clean list", { data: [pool({ contract: SBTC, priceUsd: 48547 })] }, 48547],
      ["the same price in two pools", { data: [pool({ contract: SBTC, priceUsd: 48547 }), pool({ contract: SBTC, priceUsd: 48547 })] }, 48547],
      ["two different prices", { data: [pool({ contract: SBTC, priceUsd: 48547 }), pool({ contract: SBTC, priceUsd: 48000 })] }, undefined],
      ["a zero beside a price", { data: [pool({ contract: SBTC, priceUsd: 48547 }), pool({ contract: SBTC, priceUsd: 0 })] }, undefined],
      ["a price sent as a string", { data: [pool({ contract: SBTC, priceUsd: "48547" })] }, undefined],
      ["a negative price", { data: [pool({ contract: SBTC, priceUsd: -1 })] }, undefined],
      ["NaN", { data: [pool({ contract: SBTC, priceUsd: Number.NaN })] }, undefined],
      ["no price field", { data: [pool({ contract: SBTC })] }, undefined],
      ["no tokens", { data: [{ poolId: "p" }] }, undefined],
      ["data not a list", { data: {} }, undefined],
      ["an empty body", {}, undefined],
      ["null", null, undefined],
      ["a list body", [], undefined],
      ["a string body", "throttled", undefined],
    ];
    const wrong = shapes.filter(([, body, want]) => api.bitflowPrices(body).get(SBTC) !== want).map(([name, body]) => `${name}: ${api.bitflowPrices(body).get(SBTC)}`);
    expect(wrong).toEqual([]);
  });

  test("CoinGecko's answer: an entry without a usable price and publish time has no CoinGecko figure", () => {
    const shapes: Array<[string, unknown, boolean]> = [
      ["a clean entry", { bitcoin: { usd: 48539, last_updated_at: NOW_S } }, true],
      ["no publish time", { bitcoin: { usd: 48539 } }, false],
      ["publish time as a string", { bitcoin: { usd: 48539, last_updated_at: String(NOW_S) } }, false],
      ["price zero", { bitcoin: { usd: 0, last_updated_at: NOW_S } }, false],
      ["price as a string", { bitcoin: { usd: "48539", last_updated_at: NOW_S } }, false],
      ["the throttle answer", { status: { error_code: 429, error_message: "You've exceeded the Rate Limit." } }, false],
      ["an empty body", {}, false],
      ["null", null, false],
      ["a list", [{ usd: 1 }], false],
    ];
    const wrong = shapes.filter(([, body, want]) => api.coingeckoPrices(body).has("bitcoin") !== want).map(([name]) => name);
    expect(wrong).toEqual([]);
  });

  test("either source failing leaves every coin unpriced, each with the reason, and counts no source", () => {
    for (const [bitflow, coingecko, why] of [
      [{ failed: "HTTP 503" }, { body: FEEDS.coingecko }, "Bitflow's pool list did not answer (HTTP 503)"],
      [{ body: FEEDS.bitflow }, { failed: "timed out" }, "CoinGecko did not answer (timed out)"],
    ] as const) {
      const c = api.checkedPrices(bitflow, coingecko, NOW_S);
      for (const coin of Object.keys(api.PRICE_SOURCES as object)) {
        expect(c.usd[coin]).toBeNull();
        expect(c.unread[coin]).toBe(why);
      }
      expect(c.sources).toEqual([]);
    }
  });

  test("a missing price never marks the run degraded; an unread balance still does", () => {
    expect(api.scoutStatus(10, NONE.zest, RANKING, NONE.hodlmm, NONE.granite, { balances: true })).toBe("ok");
    expect(api.scoutStatus(10, NONE.zest, RANKING, NONE.hodlmm, NONE.granite, { balances: false })).toBe("degraded");
  });
});
