/**
 * A wallet balance that could not be read is said to be unread, never shown as 0 or sized from; a coin with no checked
 * price keeps its amount and has no dollar figure.
 *
 * Run: bun test skills/zbg-yield-scout/tests/balance-read.test.ts
 *
 * Plain version: when Hiro's balance read failed, or answered in a shape the scout does not read, every coin came out
 * as 0 sBTC, 0 STX and 0 USDCx worth $0. The report printed those zeros, the idle tile could say $0, and the options
 * were sized from them. Now an unread balance is null and named as unread, the run is degraded, and no option is
 * sized from it. A coin whose price could not be checked has its amount shown, no dollar figure, and nothing sized
 * from it; that alone does not degrade the run, because the positions were still read.
 *
 * The class drives the pure wallet read through every answer the balance read can give and every way a price can go
 * unchecked; two command line scans check the same end to end, through a stub for the Stacks reads (Bitflow and
 * CoinGecko stay the real hosts).
 */
import { describe, expect, test } from "bun:test";
import * as scoutModule from "../zbg-yield-scout.ts";

const api = scoutModule as unknown as Record<string, Function>;
const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const SCOUT = new URL("../zbg-yield-scout.ts", import.meta.url).pathname;
const SBTC = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token::sbtc-token";
const USDCX = "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx::usdcx-token";

/** A clean answer: 0.0025 sBTC, 40 STX (10 locked), 5 USDCx. */
const GOOD_BAL = { stx: { balance: "40000000", locked: "10000000" }, fungible_tokens: { [SBTC]: { balance: "250000" }, [USDCX]: { balance: "5000000" } } };
const FEEDS = await Bun.file(new URL("./fixtures/price-feeds-2026-12-07.json", import.meta.url).pathname).json();
type Gecko = Record<string, { usd: number; last_updated_at: number }>;
/** The prices as checked from Bitflow's and CoinGecko's answers of 7 December 2026, less any CoinGecko ids dropped. */
const checked = (drop: string[] = [], bitflow: unknown = { body: FEEDS.bitflow }) => {
  const gecko = Object.fromEntries(Object.entries(FEEDS.coingecko as Gecko).filter(([id]) => !drop.includes(id)));
  return api.checkedPrices(bitflow, { body: gecko }, FEEDS.read_at);
};
const PRICED = checked();
const GECKO_ID = { sbtc: "bitcoin", stx: "blockstack" } as const;

/** Every way the balance read can come back that is not a clean answer. Null is what a failed fetch hands on. */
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
  ["a held token with no balance", { stx: { balance: "40000000", locked: "0" }, fungible_tokens: { [SBTC]: {} } }],
  ["a held token balance not a number", { stx: { balance: "40000000", locked: "0" }, fungible_tokens: { [USDCX]: { balance: "five" } } }],
  ["a list body", []],
  ["a string body", "rate limited"],
];

/** Every way a coin can be left without a checked price. Each reason is decided in the price check itself. */
const UNCHECKED: Array<[string, (coin: "sbtc" | "stx") => unknown]> = [
  ["CoinGecko gave no price for it", (coin) => checked([GECKO_ID[coin]])],
  ["CoinGecko was throttled", () => api.checkedPrices({ body: FEEDS.bitflow }, { failed: "throttled, HTTP 429" }, FEEDS.read_at)],
  ["Bitflow's pool list did not answer", () => checked([], { failed: "HTTP 500" })],
  ["CoinGecko's price was stale", () => api.checkedPrices({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, FEEDS.read_at + 3600)],
];

const NONE = {
  zest: { has_position: false, state: "none", detail: "", holdings: [], debt: [] },
  granite: { has_position: false, state: "none", detail: "" },
  hodlmm: { has_position: false, pools: [], unread: [] },
};
const RANKING = { protocols: ["Zest", "Granite", "HODLMM"], out_of: 3, not_read: [] };
const OPTION = [{ protocol: "HODLMM", pool: "STX-USDCx-10bps", apy_pct: 12, daily_usd: 1, monthly_usd: 30, gas_to_enter_stx: 0.02, note: "" }];
const ZEST_RATES = () => (scoutModule.ZEST_ASSETS as ReadonlyArray<{ key?: string }>).filter((a) => a.key).map((asset) => ({ asset, rate: { supply_apy_pct: 4, utilization_pct: 50 } }));
const COINS = ["sbtc", "stx", "usdcx"] as const;
const SAYS_ZERO_OR_NONE = /No active positions|is idle in wallet|All \$0|\$0\b/;

describe("what a person is told when the balance read fails", () => {
  test("a wallet whose balance read failed is told its balances could not be read, never shown 0 or $0", () => {
    const read = api.walletFrom(null, PRICED);
    for (const k of COINS) {
      expect(read.balances[k].amount).toBeNull();
      expect(read.balances[k].usd).toBeNull();
    }
    expect(read.balances_read).toBe(false);
    const move = api.getBestMove(read.balances, NONE.zest, NONE.granite, NONE.hodlmm, OPTION, RANKING, read.free);
    expect(move.recommendation).toMatch(/could not read your wallet balances/i);
    expect(move.recommendation).not.toMatch(SAYS_ZERO_OR_NONE);
    expect(move.idle_capital_usd).toBeNull();
    expect(move.opportunity_cost_daily_usd).toBeNull();
    expect(api.scoutStatus(10, NONE.zest, RANKING, NONE.hodlmm, NONE.granite, { balances: false })).toBe("degraded");
  });

  test("a wallet that really holds nothing is still shown 0, because that zero was read", () => {
    const read = api.walletFrom({ stx: { balance: "0", locked: "0" }, fungible_tokens: {} }, PRICED);
    expect(read.balances_read).toBe(true);
    for (const k of COINS) expect(read.balances[k]).toMatchObject({ amount: 0, usd: 0 });
    expect(api.scoutStatus(10, NONE.zest, RANKING, NONE.hodlmm, NONE.granite, { balances: true })).toBe("ok");
  });
});

describe("the class: every answer the balance read can give, and every way a price goes unchecked", () => {
  test("a broken balance answer is unread: every coin null, nothing sized, idle unknown, the run degraded", () => {
    const wrong: string[] = [];
    for (const [name, body] of BAL_BROKEN) {
      const read = api.walletFrom(body, PRICED);
      if (read.balances_read !== false) wrong.push(`${name}: called read`);
      for (const k of COINS) {
        if (read.balances[k].amount !== null || read.balances[k].usd !== null) wrong.push(`${name}: ${k} shown as ${JSON.stringify(read.balances[k])}`);
        if (read.free[k].amount !== null || read.free[k].usd !== null) wrong.push(`${name}: free ${k} ${JSON.stringify(read.free[k])}`);
      }
      if (read.fungibleTokens !== null) wrong.push(`${name}: token map handed on`);
      if (read.sources.includes("hiro-balances")) wrong.push(`${name}: counted as a source`);
      const zest = api.zestOptions(read.free, ZEST_RATES());
      for (const o of zest.options) if (o.daily_usd !== null || o.monthly_usd !== null) wrong.push(`${name}: ${o.pool} sized at ${o.daily_usd}`);
      const move = api.getBestMove(read.balances, NONE.zest, NONE.granite, NONE.hodlmm, OPTION, RANKING, read.free);
      if (move.idle_capital_usd !== null || move.opportunity_cost_daily_usd !== null) wrong.push(`${name}: idle ${move.idle_capital_usd}, missed ${move.opportunity_cost_daily_usd}`);
      if (!/could not read your wallet balances/i.test(move.recommendation) || SAYS_ZERO_OR_NONE.test(move.recommendation)) wrong.push(`${name}: "${move.recommendation}"`);
      if (api.scoutStatus(10, NONE.zest, RANKING, NONE.hodlmm, NONE.granite, { balances: read.balances_read }) !== "degraded") wrong.push(`${name}: run not degraded`);
    }
    expect(wrong).toEqual([]);
  });

  test("an sBTC or STX price that could not be checked leaves that coin's dollars blank and sizes nothing from it, and the run stays ok", () => {
    const wrong: string[] = [];
    for (const coin of ["sbtc", "stx"] as const) for (const [name, prices] of UNCHECKED) {
      const read = api.walletFrom(GOOD_BAL, prices(coin));
      const tag = `${coin} price ${name}`;
      if (read.prices[coin] !== null) wrong.push(`${tag}: price ${read.prices[coin]}`);
      if (read.balances[coin].usd !== null || read.free[coin].usd !== null) wrong.push(`${tag}: dollars ${read.balances[coin].usd}`);
      if (read.balances[coin].amount === null) wrong.push(`${tag}: the amount, which was read, was dropped`);
      if (read.sources.includes(`checked-price-${coin}`)) wrong.push(`${tag}: counted as a source`);
      const row = api.zestOptions(read.free, ZEST_RATES()).options.find((o: { pool: string }) => o.pool.toLowerCase().startsWith(coin === "sbtc" ? "sbtc" : "stx "));
      if (!row || row.daily_usd !== null) wrong.push(`${tag}: Zest row sized at ${row?.daily_usd}`);
      const move = api.getBestMove(read.balances, NONE.zest, NONE.granite, NONE.hodlmm, OPTION, RANKING, read.free);
      if (move.idle_capital_usd !== null) wrong.push(`${tag}: idle ${move.idle_capital_usd}`);
      // The positions were read; only a dollar figure is missing, and it is named, so the run is not called degraded.
      if (api.scoutStatus(10, NONE.zest, RANKING, NONE.hodlmm, NONE.granite, { balances: read.balances_read }) !== "ok") wrong.push(`${tag}: run degraded by a price`);
    }
    expect(wrong).toEqual([]);
  });
});

/** A command line scan with the balance endpoint answering `balances`, every contract read answering u0. */
async function scanWith(balances: (req: Request) => Response) {
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith(`/address/${W}/balances`)) return balances(req);
      if (u.pathname.endsWith("/state-v1/get-user-position")) return Response.json({ okay: true, result: "0x09" });
      if (u.pathname.includes("/call-read/")) return Response.json({ okay: true, result: "0x0701" + "0".repeat(32) });
      return Response.json({});
    },
  });
  try {
    const p = Bun.spawn(["bun", "run", SCOUT, "run", "--wallet", W], { env: { ...process.env, HIRO_API: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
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
    test(`when ${name}, the scan shows no balance as 0, sizes no option, and says the balances could not be read`, async () => {
      const j = await scanWith(answer);
      expect(j.status).toBe("degraded");
      for (const k of COINS) expect(j.what_you_have[k]).toMatchObject({ amount: null, usd: null });
      expect(j.best_move.idle_capital_usd).toBeNull();
      expect(j.best_move.recommendation).toMatch(/could not read your wallet balances/i);
      for (const o of j.smart_options) expect(o.daily_usd).toBeNull();
      expect(j.rendered_report).toMatch(/\| sBTC +\| unknown +\|/);
      expect(j.rendered_report).not.toMatch(/\| sBTC +\| 0 +\|/);
      // The total a person reads first, and the sentence saying why it is blank.
      expect(j.rendered_report).toMatch(/\| \*\*Wallet Total\*\* \|\s+\| \*\*unknown\*\* \|/);
      expect(j.rendered_report).toContain("Could not read your wallet balances this run, so these amounts are unknown, not zero.");
    }, 90_000);
  }
});
