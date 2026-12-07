/**
 * The sBTC break price comes only from a pool that prices sBTC in dollars, read with that pool's own decimals.
 *
 * Run: bun test skills/zbg-yield-scout/tests/break-price.test.ts
 *
 * Plain version: the scout took the first held pool whose NAME contained "sBTC" and read its bin prices as if it were
 * sBTC/USDCx. STX/sBTC matches that name, and its bins price STX in sBTC, so an STX/sBTC holder was told sBTC would
 * leave their range at about four cents. SmartX runs this scout on every wallet load.
 *
 * The chain answers below are mainnet reads from 7 December 2026: pool 1 (sBTC/USDCx) and pool 6 (STX/sBTC) `get-pool`,
 * and `dlmm-core-v-1-1.get-bin-price` at each pool's active bin. Bitflow priced sBTC at $47,379 and STX at $0.2081 the
 * same minute; read as the pool's own pair, pool 1's bin is $46,841.52 and pool 6's is 0.0000044114 sBTC per STX.
 */
import { describe, expect, test } from "bun:test";
import { binPriceUsd, getBreakPrices, HODLMM_POOLS, renderReport } from "../zbg-yield-scout.ts";

const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const LIVE = await Bun.file(new URL("./fixtures/break-price-2026-12-07.json", import.meta.url).pathname).json();
const POOL1_GET_POOL: string = LIVE.dlmm_1.get_pool;
const POOL6_GET_POOL: string = LIVE.dlmm_6.get_pool;
const POOL1_ACTIVE_PRICE: string = LIVE.dlmm_1.get_bin_price_at_active;
const POOL6_ACTIVE_PRICE: string = LIVE.dlmm_6.get_bin_price_at_active;

const NO_GRANITE = { has_position: false, detail: "none" } as never;

type Read = (contract: string, fn: string, args?: string[]) => Promise<{ okay: boolean; result?: string }>;

function defOf(id: number) {
  const d = HODLMM_POOLS.find((p) => p.id === id);
  if (!d) throw new Error(`no pool ${id}`);
  return d;
}

function held(id: number, bins = { min: 154, max: 154, count: 1 }, name = defOf(id).name) {
  return { pool_id: id, name, in_range: true, active_bin: bins.min, user_bins: bins, dlp_shares: "1", holdings: null, estimated_value_usd: null };
}

function positions(...pools: ReturnType<typeof held>[]) {
  return { has_position: pools.length > 0, pools, unread: [] } as never;
}

/** Answers with the live reads: each pool's own `get-pool`, and each pool's own active-bin price. */
function liveRead(calls: string[]): Read {
  return async (contract, fn) => {
    calls.push(`${contract.split(".")[1]} ${fn}`);
    if (fn === "get-pool" && contract === defOf(1).contract) return { okay: true, result: POOL1_GET_POOL };
    if (fn === "get-pool" && contract === defOf(6).contract) return { okay: true, result: POOL6_GET_POOL };
    if (fn === "get-bin-price") {
      // The last get-pool read decides which pool this price belongs to, as the skill reads them in that order.
      const last = calls.filter((c) => c.endsWith("get-pool")).pop() ?? "";
      return { okay: true, result: last.includes("sbtc-usdcx") ? POOL1_ACTIVE_PRICE : POOL6_ACTIVE_PRICE };
    }
    return { okay: false };
  };
}

describe("an sBTC break price", () => {
  test("an STX/sBTC holder is never shown an sBTC break price of a few cents", async () => {
    const calls: string[] = [];
    const { breakPrices } = await getBreakPrices(positions(held(6)), NO_GRANITE, 47379, liveRead(calls));
    expect(breakPrices.hodlmm_range_exit_low_usd).toBeNull();
    expect(breakPrices.hodlmm_range_exit_high_usd).toBeNull();
    expect(breakPrices.hodlmm_range_exit_pool).toBeNull();
  });

  test("an sBTC/USDCx holder sees the range in dollars, at the pool's own price", async () => {
    const calls: string[] = [];
    const { breakPrices } = await getBreakPrices(positions(held(1)), NO_GRANITE, 47379, liveRead(calls));
    expect(breakPrices.hodlmm_range_exit_low_usd).toBe(46841.52);
    expect(breakPrices.hodlmm_range_exit_high_usd).toBe(46841.52);
    expect(breakPrices.hodlmm_range_exit_pool).toBe("sBTC-USDCx-10bps");
  });

  test("a wallet holding STX/sBTC before sBTC/USDCx gets the sBTC/USDCx range, read from that pool", async () => {
    const calls: string[] = [];
    const { breakPrices } = await getBreakPrices(positions(held(6), held(1)), NO_GRANITE, 47379, liveRead(calls));
    expect(breakPrices.hodlmm_range_exit_low_usd).toBe(46841.52);
    expect(breakPrices.hodlmm_range_exit_pool).toBe("sBTC-USDCx-10bps");
    expect(calls).toContain("dlmm-pool-sbtc-usdcx-v-1-bps-10 get-pool");
    expect(calls).not.toContain("dlmm-pool-stx-sbtc-v-1-bps-15 get-pool");
  });

  test("a held sBTC/USDCx pool with no bins listed does not hide a second one that has them", async () => {
    const calls: string[] = [];
    const read: Read = async (contract, fn, args) => {
      // Pool 17 is pool 1's twin (same pair, same step); its own answer here is pool 1's, recorded the same way.
      if (fn === "get-pool" && contract === defOf(17).contract) {
        calls.push(`${contract.split(".")[1]} ${fn}`);
        return { okay: true, result: POOL1_GET_POOL };
      }
      return liveRead(calls)(contract, fn, args);
    };
    const empty = { ...held(1), user_bins: null };
    const { breakPrices } = await getBreakPrices(positions(empty as never, held(17)), NO_GRANITE, 47379, read);
    expect(breakPrices.hodlmm_range_exit_pool).toBe("sBTC-USDCx-10bps-v2");
    expect(breakPrices.hodlmm_range_exit_low_usd).toBe(46841.52);
  });

  test("the pool is known by its id, so a name that mentions sBTC cannot pass STX/sBTC off as a dollar pool", async () => {
    const calls: string[] = [];
    const { breakPrices } = await getBreakPrices(positions(held(6, undefined, "sBTC-USDCx-10bps")), NO_GRANITE, 47379, liveRead(calls));
    expect(breakPrices.hodlmm_range_exit_low_usd).toBeNull();
  });
});

/** Section 5 of the report, the break prices, on its own: section 4 is headed "Best Safe Move". */
function report(bp: Record<string, unknown>, pools = [held(1)]): string {
  return breakSection({
    status: "ok", wallet: WALLET,
    what_you_have: { sbtc: { amount: 0, usd: 0 }, stx: { amount: 0, usd: 0 }, usdcx: { amount: 0, usd: 0 } },
    zbg_positions: {
      zest: { has_position: false, state: "none", detail: "none", holdings: [], debt: [] },
      granite: { has_position: false, detail: "none" },
      hodlmm: { has_position: pools.length > 0, pools, unread: [] },
    },
    smart_options: [], ranking_measured: { protocols: [], out_of: 3, not_read: [] },
    best_move: { recommendation: "", idle_capital_usd: 0, opportunity_cost_daily_usd: 0 },
    break_prices: bp, data_sources: [], rendered_report: "", error: null,
  } as never);
}

function breakSection(result: never): string {
  const text = renderReport(result);
  const at = text.indexOf("## 5. Break Prices");
  if (at < 0) throw new Error("the report has no break-price section");
  return text.slice(at);
}

describe("what the report says about the range", () => {
  test("a position the price has left is never called safe", () => {
    const below = report({ hodlmm_range_exit_low_usd: 50000, hodlmm_range_exit_high_usd: 52000, granite_liquidation_usd: null, current_sbtc_price_usd: 47379, hodlmm_range_exit_pool: "sBTC-USDCx-10bps" });
    expect(below).not.toMatch(/safe/i);
    expect(below).toMatch(/below your sBTC-USDCx-10bps range/);
    const above = report({ hodlmm_range_exit_low_usd: 40000, hodlmm_range_exit_high_usd: 45000, granite_liquidation_usd: null, current_sbtc_price_usd: 47379, hodlmm_range_exit_pool: "sBTC-USDCx-10bps" });
    expect(above).not.toMatch(/safe/i);
    expect(above).toMatch(/above your sBTC-USDCx-10bps range/);
  });

  test("a position the price is inside gets its distance to each edge", () => {
    const inside = report({ hodlmm_range_exit_low_usd: 45000, hodlmm_range_exit_high_usd: 50000, granite_liquidation_usd: null, current_sbtc_price_usd: 47379, hodlmm_range_exit_pool: "sBTC-USDCx-10bps" });
    expect(inside).toMatch(/inside your sBTC-USDCx-10bps range: \$2,379 above the low exit, \$2,621 below the high exit/);
  });

  test("an STX/sBTC holder is told why there is no sBTC break price, not shown one", () => {
    const text = report({ hodlmm_range_exit_low_usd: null, hodlmm_range_exit_high_usd: null, granite_liquidation_usd: null, current_sbtc_price_usd: 47379, hodlmm_range_exit_pool: null }, [held(6)]);
    expect(text).not.toMatch(/HODLMM range exit \(low\)/);
    expect(text).toMatch(/STX-sBTC-15bps prices STX in sBTC, not sBTC in dollars/);
  });
});

/**
 * The whole class, generated: every pool the scout knows, held alone and before each other pool. The oracle reads
 * each pool's pair from its CONTRACT name, not from the skill's own pair fields, and has its own decimals table.
 */
describe("the class: every pool and every pair", () => {
  const DECIMALS: Record<string, number> = { sbtc: 8, usdcx: 6, stx: 6, aeusdc: 6, usdh: 8, ststx: 6, zest: 6, leo: 6 };
  const DOLLARS = new Set(["usdcx", "aeusdc", "usdh"]);
  const pairOf = (contract: string) => {
    const m = /\.dlmm-pool-([a-z]+)-([a-z]+)-v-/.exec(contract);
    if (!m) throw new Error(`cannot read the pair of ${contract}`);
    return { x: m[1], y: m[2] };
  };
  const BINS = { min: 480, max: 523, count: 44 };
  const rawAt = (signed: number) => 4_000_000_000n + BigInt(signed) * 1_000_000n;

  /** A `get-pool` answer: (ok (tuple (initial-price u...) (bin-step u...))). */
  const uint = (n: bigint) => "01" + n.toString(16).padStart(32, "0");
  const key = (k: string) => k.length.toString(16).padStart(2, "0") + Buffer.from(k).toString("hex");
  const GET_POOL = "0x070c00000002" + key("bin-step") + uint(10n) + key("initial-price") + uint(4_000_000_000n);

  function fakeRead(calls: string[]): Read {
    return async (contract, fn, args = []) => {
      calls.push(`${contract} ${fn}`);
      if (fn === "get-pool") return { okay: true, result: GET_POOL };
      if (fn === "get-bin-price") {
        let v = BigInt("0x" + args[2].slice(4));
        if (v >= 1n << 127n) v -= 1n << 128n;
        return { okay: true, result: "0x07" + uint(rawAt(Number(v))) };
      }
      return { okay: false };
    };
  }

  function expected(order: number[]) {
    const pick = order.map(defOf).find((d) => {
      const { x, y } = pairOf(d.contract);
      return x === "sbtc" && DOLLARS.has(y);
    });
    if (!pick) return { pool: null, low: null, high: null, contract: null };
    const { x, y } = pairOf(pick.contract);
    const usd = (signed: number) => Math.round(Number(rawAt(signed)) / 1e8 * 10 ** (DECIMALS[x] - DECIMALS[y]) * 100) / 100;
    return { pool: pick.name, low: usd(BINS.min - 500), high: usd(BINS.max - 500), contract: pick.contract };
  }

  test("every pool alone and before every other gives the pool and price the rule says", async () => {
    const wrong: string[] = [];
    const ids = HODLMM_POOLS.map((p) => p.id);
    const orders = [...ids.map((a) => [a]), ...ids.flatMap((a) => ids.filter((b) => b !== a).map((b) => [a, b]))];
    for (const order of orders) {
      const calls: string[] = [];
      const want = expected(order);
      const { breakPrices } = await getBreakPrices(positions(...order.map((id) => held(id, BINS))), NO_GRANITE, 47379, fakeRead(calls));
      const got = { pool: breakPrices.hodlmm_range_exit_pool ?? null, low: breakPrices.hodlmm_range_exit_low_usd, high: breakPrices.hodlmm_range_exit_high_usd };
      const readFrom = calls.filter((c) => c.endsWith(" get-pool")).map((c) => c.split(" ")[0]);
      const readOk = want.contract === null ? readFrom.length === 0 : readFrom.length === 1 && readFrom[0] === want.contract;
      if (got.pool !== want.pool || got.low !== want.low || got.high !== want.high || !readOk) {
        wrong.push(`[${order.join(",")}]: wanted ${JSON.stringify({ ...want, contract: undefined })}, got ${JSON.stringify(got)}, read ${readFrom.join(",") || "nothing"}`);
      }
    }
    expect(orders.length).toBe(HODLMM_POOLS.length ** 2);
    expect(wrong).toEqual([]);
  });

  test("a bin price is read with its own pool's decimals, for sBTC against every coin in the table", () => {
    const raw = 4_684_151_850_100n;
    for (const y of Object.keys(DECIMALS)) {
      const want = DOLLARS.has(y) ? Math.round(Number(raw) / 1e8 * 10 ** (DECIMALS.sbtc - DECIMALS[y]) * 100) / 100 : null;
      expect(binPriceUsd({ tokenX: "sbtc", tokenY: y }, raw), y).toBe(want);
      expect(binPriceUsd({ tokenX: y, tokenY: "sbtc" }, raw), `${y} in sBTC`).toBeNull();
    }
  });

  test("the skill's pair fields agree with every pool's contract", () => {
    for (const d of HODLMM_POOLS) expect({ id: d.id, ...pairOf(d.contract) }).toEqual({ id: d.id, x: d.tokenX, y: d.tokenY });
  });
});
