/**
 * The engine's sBTC break price comes only from a pool that prices sBTC in dollars, read with that pool's own
 * decimals, exactly as zbg-yield-scout's does.
 *
 * Run: bun test skills/stacks-alpha-engine/tests/break-price.test.ts
 *
 * Plain version: the engine took the first held pool whose NAME contained "sBTC" and divided its bin prices by a fixed
 * 1e6, the sBTC/USDCx scale. STX/sBTC matches that name and its bins price STX in sBTC, so an STX/sBTC holder running
 * the scan was shown an sBTC range exit of about four cents. The scout had the same defect and the same fix; this file
 * uses the scout's live fixture, and checks the two skills agree on every pool and pair.
 *
 * Each skill keeps its own copy of the reader: skills are installed one directory at a time, so one cannot import
 * the other.
 */
import { describe, expect, test } from "bun:test";
import * as engine from "../stacks-alpha-engine.ts";
import { breakPriceLines, getBreakPrices, HODLMM_POOLS } from "../stacks-alpha-engine.ts";
import { getBreakPrices as scoutBreakPrices } from "../../zbg-yield-scout/zbg-yield-scout.ts";

const LIVE = await Bun.file(new URL("../../zbg-yield-scout/tests/fixtures/break-price-2026-12-07.json", import.meta.url).pathname).json();
const POOL1_GET_POOL: string = LIVE.dlmm_1.get_pool;
const POOL6_GET_POOL: string = LIVE.dlmm_6.get_pool;
const POOL1_ACTIVE_PRICE: string = LIVE.dlmm_1.get_bin_price_at_active;
const POOL6_ACTIVE_PRICE: string = LIVE.dlmm_6.get_bin_price_at_active;

type Read = (contract: string, fn: string, args?: string[]) => Promise<{ okay: boolean; result?: string }>;

function defOf(id: number) {
  const d = HODLMM_POOLS.find((p) => p.id === id);
  if (!d) throw new Error(`no pool ${id}`);
  return d;
}

function held(id: number, bins: { min: number; max: number; count: number } | null = { min: 154, max: 154, count: 1 }, name = defOf(id).name) {
  return { pool_id: id, name, in_range: true, active_bin: 154, user_bins: bins, dlp_shares: "1", holdings: null, estimated_value_usd: null };
}

function positions(...pools: ReturnType<typeof held>[]) {
  return { has_position: pools.length > 0, pools, unread: [] } as never;
}

/** Answers with the live reads: each pool's own `get-pool`, and each pool's own active-bin price. */
function liveRead(calls: string[]): Read {
  return async (contract, fn) => {
    calls.push(`${contract.split(".")[1]} ${fn}`);
    if (fn === "get-pool" && (contract === defOf(1).contract || contract === defOf(17).contract)) return { okay: true, result: POOL1_GET_POOL };
    if (fn === "get-pool" && contract === defOf(6).contract) return { okay: true, result: POOL6_GET_POOL };
    if (fn === "get-bin-price") {
      const last = calls.filter((c) => c.endsWith("get-pool")).pop() ?? "";
      return { okay: true, result: last.includes("sbtc-usdcx") ? POOL1_ACTIVE_PRICE : POOL6_ACTIVE_PRICE };
    }
    return { okay: false };
  };
}

describe("the engine's sBTC break price", () => {
  test("an STX/sBTC holder is never shown an sBTC break price of a few cents", async () => {
    const { breakPrices } = await getBreakPrices(positions(held(6)), 47379, liveRead([]));
    expect(breakPrices.hodlmm_range_exit_low_usd).toBeNull();
    expect(breakPrices.hodlmm_range_exit_high_usd).toBeNull();
    expect(breakPrices.hodlmm_range_exit_pool).toBeNull();
  });

  test("an sBTC/USDCx holder sees the range in dollars, at the pool's own price", async () => {
    const { breakPrices } = await getBreakPrices(positions(held(1)), 47379, liveRead([]));
    expect(breakPrices.hodlmm_range_exit_low_usd).toBe(46841.52);
    expect(breakPrices.hodlmm_range_exit_high_usd).toBe(46841.52);
    expect(breakPrices.hodlmm_range_exit_pool).toBe("sBTC-USDCx-10bps");
  });

  test("a wallet holding STX/sBTC before sBTC/USDCx gets the sBTC/USDCx range, read from that pool", async () => {
    const calls: string[] = [];
    const { breakPrices } = await getBreakPrices(positions(held(6), held(1)), 47379, liveRead(calls));
    expect(breakPrices.hodlmm_range_exit_low_usd).toBe(46841.52);
    expect(breakPrices.hodlmm_range_exit_pool).toBe("sBTC-USDCx-10bps");
    expect(calls).toContain("dlmm-pool-sbtc-usdcx-v-1-bps-10 get-pool");
    expect(calls).not.toContain("dlmm-pool-stx-sbtc-v-1-bps-15 get-pool");
  });

  test("a held sBTC/USDCx pool with no bins listed does not hide a second one that has them", async () => {
    const { breakPrices } = await getBreakPrices(positions(held(1, null), held(17)), 47379, liveRead([]));
    expect(breakPrices.hodlmm_range_exit_pool).toBe("sBTC-USDCx-10bps-v2");
    expect(breakPrices.hodlmm_range_exit_low_usd).toBe(46841.52);
  });

  test("the pool is known by its id, so a name that mentions sBTC cannot pass STX/sBTC off as a dollar pool", async () => {
    const { breakPrices } = await getBreakPrices(positions(held(6, undefined, "sBTC-USDCx-10bps")), 47379, liveRead([]));
    expect(breakPrices.hodlmm_range_exit_low_usd).toBeNull();
  });
});

function section(bp: Record<string, unknown>, pools = [held(1)], priceRead = true): string {
  return breakPriceLines({
    available: { price_sbtc: priceRead },
    break_prices: bp,
    positions: { hodlmm: { has_position: pools.length > 0, pools, unread: [] } },
  } as never).join("\n");
}

describe("what the engine's report says about the range", () => {
  const exits = (low: number, high: number) => ({ hodlmm_range_exit_low_usd: low, hodlmm_range_exit_high_usd: high, hodlmm_range_exit_pool: "sBTC-USDCx-10bps", current_sbtc_price_usd: 47379 });

  test("each range exit row names the pool it came from", () => {
    const text = section(exits(45000, 50000));
    expect(text).toMatch(/\| HODLMM range exit \(low, sBTC-USDCx-10bps\) \| \*\*\$45,000\*\* \|/);
    expect(text).toMatch(/\| HODLMM range exit \(high, sBTC-USDCx-10bps\) \| \*\*\$50,000\*\* \|/);
  });

  test("a position the price has left is never called safe, and is told it earns no fees", () => {
    const below = section(exits(50000, 52000));
    expect(below).not.toMatch(/safe/i);
    expect(below).toMatch(/sBTC at \$47,379 is below your sBTC-USDCx-10bps range \(\$50,000 to \$52,000\): it earns no fees/);
    const above = section(exits(40000, 45000));
    expect(above).not.toMatch(/safe/i);
    expect(above).toMatch(/is above your sBTC-USDCx-10bps range/);
  });

  test("a position the price is inside gets its distance to each edge", () => {
    expect(section(exits(45000, 50000))).toMatch(/inside your sBTC-USDCx-10bps range: \$2,379 above the low exit, \$2,621 below the high exit/);
  });

  test("with no sBTC price read, nothing is said about where the price sits", () => {
    const text = section(exits(45000, 50000), [held(1)], false);
    expect(text).not.toMatch(/inside your|below your|above your/);
    expect(text).toMatch(/\| Current sBTC price \| unknown \|/);
  });

  test("an STX/sBTC holder is told why there is no sBTC break price, not shown one", () => {
    const text = section({ hodlmm_range_exit_low_usd: null, hodlmm_range_exit_high_usd: null, hodlmm_range_exit_pool: null, current_sbtc_price_usd: 47379 }, [held(6)]);
    expect(text).not.toMatch(/HODLMM range exit \(low/);
    expect(text).toMatch(/No sBTC break price for STX-sBTC-15bps: STX-sBTC-15bps prices STX in sBTC, not sBTC in dollars\./);
  });
});

/**
 * The whole class, generated: every pool the engine knows, held alone and before each other pool. The oracle reads
 * each pool's pair from its CONTRACT name and has its own decimals table. The scout is run on the same chain for
 * every case, so the two skills cannot drift apart.
 */
describe("the class: every pool and every pair, and the scout agrees", () => {
  const DECIMALS: Record<string, number> = { sbtc: 8, usdcx: 6, stx: 6, aeusdc: 6, usdh: 8, ststx: 6, zest: 6, leo: 6 };
  const DOLLARS = new Set(["usdcx", "aeusdc", "usdh"]);
  const pairOf = (contract: string) => {
    const m = /\.dlmm-pool-([a-z]+)-([a-z]+)-v-/.exec(contract);
    if (!m) throw new Error(`cannot read the pair of ${contract}`);
    return { x: m[1], y: m[2] };
  };
  const BINS = { min: 480, max: 523, count: 44 };
  const rawAt = (signed: number) => 4_000_000_000n + BigInt(signed) * 1_000_000n;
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

  test("every pool alone and before every other gives the pool and price the rule says, and the scout's answer", async () => {
    const wrong: string[] = [];
    const ids = HODLMM_POOLS.map((p) => p.id);
    const orders = [...ids.map((a) => [a]), ...ids.flatMap((a) => ids.filter((b) => b !== a).map((b) => [a, b]))];
    for (const order of orders) {
      const calls: string[] = [];
      const want = expected(order);
      const pools = positions(...order.map((id) => held(id, BINS)));
      const { breakPrices } = await getBreakPrices(pools, 47379, fakeRead(calls));
      const got = { pool: breakPrices.hodlmm_range_exit_pool ?? null, low: breakPrices.hodlmm_range_exit_low_usd, high: breakPrices.hodlmm_range_exit_high_usd };
      const readFrom = calls.filter((c) => c.endsWith(" get-pool")).map((c) => c.split(" ")[0]);
      const readOk = want.contract === null ? readFrom.length === 0 : readFrom.length === 1 && readFrom[0] === want.contract;
      if (got.pool !== want.pool || got.low !== want.low || got.high !== want.high || !readOk) {
        wrong.push(`[${order.join(",")}]: wanted ${JSON.stringify({ ...want, contract: undefined })}, got ${JSON.stringify(got)}, read ${readFrom.join(",") || "nothing"}`);
      }
      const scout = (await scoutBreakPrices(pools, { has_position: false, detail: "none" } as never, 47379, fakeRead([]))).breakPrices;
      const scoutGot = { pool: scout.hodlmm_range_exit_pool, low: scout.hodlmm_range_exit_low_usd, high: scout.hodlmm_range_exit_high_usd };
      if (JSON.stringify(scoutGot) !== JSON.stringify(got)) wrong.push(`[${order.join(",")}]: engine ${JSON.stringify(got)}, scout ${JSON.stringify(scoutGot)}`);
    }
    expect(orders.length).toBe(HODLMM_POOLS.length ** 2);
    expect(wrong).toEqual([]);
  });

  test("a bin price is read with its own pool's decimals, for sBTC against every coin in the table", () => {
    const raw = 4_684_151_850_100n;
    // Through the module object, so this file still loads where the reader does not exist yet.
    const binPriceUsd = (engine as unknown as Record<string, (def: { tokenX: string; tokenY: string }, raw: bigint) => number | null>).binPriceUsd;
    expect(typeof binPriceUsd).toBe("function");
    for (const y of Object.keys(DECIMALS)) {
      const want = DOLLARS.has(y) ? Math.round(Number(raw) / 1e8 * 10 ** (DECIMALS.sbtc - DECIMALS[y]) * 100) / 100 : null;
      expect(binPriceUsd({ tokenX: "sbtc", tokenY: y }, raw), y).toBe(want);
      expect(binPriceUsd({ tokenX: y, tokenY: "sbtc" }, raw), y + " in sBTC").toBeNull();
    }
  });

  test("the engine's pair fields agree with every pool's contract", () => {
    for (const d of HODLMM_POOLS) expect({ id: d.id, ...pairOf(d.contract) }).toEqual({ id: d.id, x: d.tokenX, y: d.tokenY });
  });
});

/**
 * A get-bin-price answer that is not a price: an err, an int, bytes cut short or with more after them, zero, a failed
 * call. The reader took the first uint it could find and read anything else as 0, so the range exit came out as $0
 * with the pool named beside it and counted as a source. Both skills now give null and say why, on the same answers.
 */
describe("a break price the chain did not give", () => {
  type Answer = { okay: boolean; result?: string } | "throws";
  const BAD: Array<[string, Answer]> = [
    ["an err response", { okay: true, result: "0x0801" + "0".repeat(31) + "1" }],
    ["an ok holding an int", { okay: true, result: "0x0700" + "0".repeat(31) + "5" }],
    ["a bare uint with no ok", { okay: true, result: "0x01" + "0".repeat(31) + "5" }],
    ["bytes that are not Clarity", { okay: true, result: "0xzz" }],
    ["a uint cut short", { okay: true, result: "0x070100000000" }],
    ["a uint with bytes after it", { okay: true, result: POOL1_ACTIVE_PRICE + "00" }],
    ["an ok holding zero", { okay: true, result: "0x0701" + "0".repeat(32) }],
    ["okay false", { okay: false }],
    ["okay with no result", { okay: true }],
    ["the call throws", "throws"],
  ];
  const GOOD: Answer = { okay: true, result: POOL1_ACTIVE_PRICE };
  const readWith = (low: Answer, high: Answer): Read => {
    let n = 0;
    return async (_contract, fn) => {
      if (fn === "get-pool") return { okay: true, result: POOL1_GET_POOL };
      const a = n++ === 0 ? low : high;
      if (a === "throws") throw new Error("socket hang up");
      return a;
    };
  };

  test("the class: never $0, never a source, always a reason naming the pool, and the same answer as the scout", async () => {
    const wrong: string[] = [];
    for (const [name, answer] of BAD) for (const side of ["low", "high", "both"] as const) {
      const tag = `${name} on ${side}`;
      const low = side === "high" ? GOOD : answer, high = side === "low" ? GOOD : answer;
      const { breakPrices: bp, sources } = await getBreakPrices(positions(held(1)), 48539, readWith(low, high));
      const lowBad = side !== "high", highBad = side !== "low";
      if (lowBad && bp.hodlmm_range_exit_low_usd !== null) wrong.push(`${tag}: low ${bp.hodlmm_range_exit_low_usd}`);
      if (highBad && bp.hodlmm_range_exit_high_usd !== null) wrong.push(`${tag}: high ${bp.hodlmm_range_exit_high_usd}`);
      if (lowBad && sources.includes("hodlmm-bin-price-low")) wrong.push(`${tag}: low counted as a source`);
      if (highBad && sources.includes("hodlmm-bin-price-high")) wrong.push(`${tag}: high counted as a source`);
      const why = (bp as unknown as Record<string, unknown>).hodlmm_range_exit_unread;
      if (!(typeof why === "string" && why.includes("sBTC-USDCx-10bps"))) wrong.push(`${tag}: no reason naming the pool (${why})`);
      if (!lowBad && bp.hodlmm_range_exit_low_usd !== 46841.52) wrong.push(`${tag}: good low side lost`);
      if (!highBad && bp.hodlmm_range_exit_high_usd !== 46841.52) wrong.push(`${tag}: good high side lost`);
      const scout = (await scoutBreakPrices(positions(held(1)), { has_position: false, detail: "none" } as never, 48539, readWith(low, high))).breakPrices;
      if (JSON.stringify({ ...scout, current_sbtc_price_usd: undefined, granite_liquidation_usd: undefined }) !== JSON.stringify({ ...bp, current_sbtc_price_usd: undefined, granite_liquidation_usd: undefined })) {
        wrong.push(`${tag}: engine ${JSON.stringify(bp)}, scout ${JSON.stringify(scout)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("the report says which exit could not be read and why, and never prints $0 for it", () => {
    const scout = {
      available: { price_sbtc: true },
      positions: { hodlmm: { pools: [held(1)] } },
      break_prices: {
        hodlmm_range_exit_low_usd: null, hodlmm_range_exit_high_usd: 46841.52, hodlmm_range_exit_pool: "sBTC-USDCx-10bps",
        hodlmm_range_exit_unread: "the low exit of sBTC-USDCx-10bps: the chain answered with an error, not a price",
        granite_liquidation_usd: null, current_sbtc_price_usd: 48539,
      },
    } as never;
    const text = breakPriceLines(scout).join("\n");
    expect(text).toMatch(/\| HODLMM range exit \(low, sBTC-USDCx-10bps\) \| not read \|/);
    expect(text).toContain("Range exit not read: the low exit of sBTC-USDCx-10bps: the chain answered with an error, not a price.");
    expect(text).not.toMatch(/range exit[^|]*\| \*\*\$0\*\*/);
  });
});
