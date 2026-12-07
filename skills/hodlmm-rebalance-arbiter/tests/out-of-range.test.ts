/**
 * A position out of range is never called in range, and "safe to rebalance" is said only on figures that were read.
 *
 * Run: bun test skills/hodlmm-rebalance-arbiter/tests/out-of-range.test.ts
 *
 * Plain version: a holder whose bins sat well away from the active bin was told "Position in range at active bin
 * 172. No rebalance needed." whenever the pool was quiet (24h volume or TVL under $10,000, which 15 of Bitflow's 19
 * pools were on 7 December 2026) or its stats did not come back, because an unread figure was read as 0. And with
 * no market price to measure slippage against, slippage read 0% and the verdict was "All signals aligned ... Safe to
 * rebalance". Now out of range is said as out of range, with the reason no rebalance is advised, a missing pool
 * figure is unread rather than 0, and an unmeasured slippage never yields a "safe" verdict.
 *
 * The network is stubbed in the shapes the endpoints send today; the sBTC reserve signal is passed in GREEN, so the
 * pool and the position alone decide the verdict.
 */
import { describe, expect, test } from "bun:test";

const { evaluateArbiter, measureSlippage } = await import("../hodlmm-rebalance-arbiter.ts");

const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const ACTIVE = 172;
const GREEN = {
  color: "GREEN", reserve_ratio: 1, score: 100, hodlmm_signal: "GREEN", sbtc_circulating: 4071,
  btc_reserve: 4071, signer_address: null, recommendation: "sBTC fully backed.",
} as never;

type Pool = Record<string, unknown>;
/** dlmm_1 as Bitflow's app list gives it, quiet or busy as asked. 48,547,000,000 raw at 8 and 6 decimals is $48,547. */
const appPool = (over: Pool = {}): Pool => ({
  poolId: "dlmm_1", tvlUsd: 367777, volumeUsd1d: 1722441, apr24h: 166.19, binStep: 10,
  tokens: { tokenX: { contract: "X", priceUsd: 48547, decimals: 8, symbol: "sBTC" }, tokenY: { contract: "Y", priceUsd: 1, decimals: 6, symbol: "USDCx" } },
  ...over,
});

function stub(app: unknown, held: number[], binPrice: string | null = "48547000000"): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/positions/")) return json({ bins: held.map((bin_id) => ({ bin_id, userLiquidity: 100 })) });
    if (url.includes("/api/quotes/v1/pools")) return json({ pools: [{ pool_id: "dlmm_1", token_x: "X", token_y: "Y", bin_step: 10 }] });
    if (url.includes("/api/app/v1/pools")) return json(app);
    if (url.includes("/api/quotes/v1/bins/")) return json({ active_bin_id: ACTIVE, bins: binPrice === null ? [] : [{ bin_id: ACTIVE, price: binPrice }] });
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

async function arbiterFor(app: unknown, held: number[] = [100, 101], binPrice?: string | null) {
  const restore = stub(app, held, binPrice);
  try { return await evaluateArbiter(WALLET, "dlmm_1", { reserve: async () => GREEN }); }
  finally { restore(); }
}

describe("an out-of-range holder", () => {
  test("in a quiet pool is told it is out of range and why no rebalance is advised, never 'in range'", async () => {
    const r = await arbiterFor({ data: [appPool({ volumeUsd1d: 5000 })] });
    expect(r.reason).not.toMatch(/in range/i);
    expect(r.reason).toMatch(/Out of range/);
    expect(r.reason).toMatch(/low volume/);
    expect(r.decision).not.toBe("IN_RANGE");
    expect(r.decision).not.toBe("REBALANCE");
  });

  test("in a pool with under $10,000 of TVL is told it is out of range and why", async () => {
    const r = await arbiterFor({ data: [appPool({ tvlUsd: 8000 })] });
    expect(r.reason).toMatch(/Out of range/);
    expect(r.reason).toMatch(/low TVL/);
    expect(r.decision).not.toBe("IN_RANGE");
  });

  test("when the pool's stats did not come back, is told the stats could not be read, never in range and never zero", async () => {
    for (const app of [{}, { data: [] }, { data: [appPool({ volumeUsd1d: undefined })] }, { data: [appPool({ tvlUsd: "big" })] }]) {
      const r = await arbiterFor(app);
      expect(r.decision, JSON.stringify(app)).toBe("DEGRADED");
      expect(r.reason).not.toMatch(/in range at/i);
      expect(r.reason).toMatch(/could not be read/);
      expect(r.signals.bin_guardian.in_range).toBe(false);
    }
  });

  test("with no market price to measure slippage against, is never told it is safe to rebalance", async () => {
    for (const [name, app, binPrice] of [
      ["no sBTC price", { data: [appPool({ tokens: { tokenX: { contract: "X", decimals: 8, symbol: "sBTC" }, tokenY: { contract: "Y", priceUsd: 1, decimals: 6, symbol: "USDCx" } } })] }, undefined],
      ["no USDCx price", { data: [appPool({ tokens: { tokenX: { contract: "X", priceUsd: 48547, decimals: 8, symbol: "sBTC" }, tokenY: { contract: "Y", decimals: 6, symbol: "USDCx" } } })] }, undefined],
      ["no active bin price", { data: [appPool()] }, null],
    ] as const) {
      const r = await arbiterFor(app, [100, 101], binPrice);
      expect(r.reason, name).not.toMatch(/safe to rebalance/i);
      expect(r.decision, name).not.toBe("REBALANCE");
      expect(r.signals.bin_guardian.slippage_pct, name).toBeNull();
    }
  });

  test("in a busy pool with every figure read is still told to rebalance", async () => {
    const r = await arbiterFor({ data: [appPool()] });
    expect(r.decision).toBe("REBALANCE");
    expect(r.reason).toMatch(/Safe to rebalance/);
  });
});

describe("an in-range holder", () => {
  test("whose APR did not come back is told the APR was not read, never 0.00%", async () => {
    const r = await arbiterFor({ data: [appPool({ apr24h: undefined })] }, [ACTIVE]);
    expect(r.decision).toBe("IN_RANGE");
    expect(r.reason).toMatch(/^Position in range at active bin 172/);
    expect(r.reason).toMatch(/APR: not read/);
    expect(r.reason).not.toMatch(/0\.00%/);
    expect(r.signals.bin_guardian.apr_24h_pct).toBeNull();
  });
});

describe("the class: every mix of pool figures, read or not, for a holder in and out of range", () => {
  test("in range only when in range; REBALANCE only on every figure read and passing; a reason for everything else", async () => {
    const wrong: string[] = [];
    const tvls: unknown[] = [367777, 8000, undefined, Number.NaN];
    const vols: unknown[] = [1722441, 5000, undefined, "lots"];
    const prices: Array<[string, Pool | null]> = [["priced", null], ["no X price", { tokenX: { contract: "X", decimals: 8, symbol: "sBTC" } }], ["far price", { tokenX: { contract: "X", priceUsd: 60000, decimals: 8, symbol: "sBTC" } }]];
    for (const tvl of tvls) for (const vol of vols) for (const [pname, tok] of prices) for (const held of [[100, 101], [ACTIVE]]) {
      const tokens = { ...(appPool().tokens as Pool), ...(tok ?? {}) };
      const r = await arbiterFor({ data: [appPool({ tvlUsd: tvl, volumeUsd1d: vol, tokens })] }, held);
      const inRange = held.includes(ACTIVE);
      const tag = `tvl ${String(tvl)}, volume ${String(vol)}, ${pname}, ${inRange ? "in" : "out of"} range`;
      const read = (v: unknown) => typeof v === "number" && Number.isFinite(v);
      const allRead = read(tvl) && read(vol) && pname !== "no X price";
      const passes = allRead && (tvl as number) >= 10000 && (vol as number) >= 10000 && pname === "priced";
      if (!inRange && /in range at/i.test(r.reason)) wrong.push(`${tag}: "${r.reason}"`);
      if (!inRange && r.decision === "IN_RANGE") wrong.push(`${tag}: IN_RANGE`);
      if (inRange && r.decision !== "IN_RANGE") wrong.push(`${tag}: ${r.decision} for a holder in range`);
      if (!inRange && (r.decision === "REBALANCE") !== passes) wrong.push(`${tag}: ${r.decision}, "${r.reason}"`);
      if (!inRange && !allRead && r.decision !== "DEGRADED") wrong.push(`${tag}: a figure unread, yet ${r.decision}`);
      if (!inRange && allRead && !passes && !(r.decision === "BLOCKED" && /Out of range; rebalance not advised/.test(r.reason))) wrong.push(`${tag}: "${r.reason}"`);
      if (/safe to rebalance/i.test(r.reason) && !passes) wrong.push(`${tag}: called safe: "${r.reason}"`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("the price gap behind 'safe to rebalance'", () => {
  /** STX against sBTC: 45,049 raw at 6 and 8 decimals, times sBTC's $48,547, is $0.2187 a STX. */
  const stxPool = (quotePrice: unknown) => ({
    poolId: "dlmm_6", tokens: {
      tokenX: { contract: "X", priceUsd: 0.2187, decimals: 6, symbol: "STX" },
      tokenY: { contract: "Y", priceUsd: quotePrice, decimals: 8, symbol: "sBTC" },
    },
  }) as never;
  const bins = { bins: [{ bin_id: ACTIVE, price: "45049" }] } as never;

  test("is measured in dollars when the pool is quoted in a coin that is not a dollar", () => {
    const slip = measureSlippage(stxPool(48547), bins, ACTIVE);
    expect(slip.why).toBeNull();
    expect(slip.pct as number).toBeLessThan(0.1);
  });

  test("with a quote coin priced at nothing, names that coin as unpriced and is never measured as a gap", () => {
    for (const quotePrice of [undefined, null, 0, -1, Number.NaN, "48547"]) {
      const slip = measureSlippage(stxPool(quotePrice), bins, ACTIVE);
      expect(slip.pct, String(quotePrice)).toBeNull();
      expect(slip.why, String(quotePrice)).toBe("no market price for sBTC");
    }
  });
});

describe("a position read the arbiter cannot trust", () => {
  /** The network as today, with the positions endpoint answering `positions` with `status`. */
  async function arbiterWith(positions: unknown, status = 200, poolId = "dlmm_1") {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });
      if (url.includes("/positions/")) return json(positions, status);
      if (url.includes("/api/quotes/v1/pools")) return json({ pools: [{ pool_id: "dlmm_1", token_x: "X", token_y: "Y", bin_step: 10 }] });
      if (url.includes("/api/app/v1/pools")) return json({ data: [appPool()] });
      if (url.includes("/api/quotes/v1/bins/")) return json({ active_bin_id: ACTIVE, bins: [{ bin_id: ACTIVE, price: "48547000000" }] });
      throw new Error(`unstubbed URL in test: ${url}`);
    }) as typeof fetch;
    try { return await evaluateArbiter(WALLET, poolId, { reserve: async () => GREEN }); }
    finally { globalThis.fetch = original; }
  }

  test("a bin with a negative liquidity figure is a failed read, never 'no position' and never 'deploy liquidity first'", async () => {
    for (const bins of [[{ bin_id: ACTIVE, userLiquidity: -100 }], [{ bin_id: 100, userLiquidity: 100 }, { bin_id: ACTIVE, userLiquidity: "-1" }]]) {
      const r = await arbiterWith({ bins });
      expect(r.decision, JSON.stringify(bins)).toBe("DEGRADED");
      expect(r.reason).toMatch(/negative/);
      expect(r.reason).not.toMatch(/No HODLMM position|Deploy liquidity first/);
    }
  });

  test("the no-bins answer, which also covers a pool the endpoint does not know, is no position only for a listed pool", async () => {
    const r = await arbiterWith({ detail: `Pool dlmm_99 not found or user ${WALLET} has no pool bins` }, 404, "dlmm_99");
    expect(r.decision).toBe("DEGRADED");
    expect(r.reason).not.toMatch(/No HODLMM position|Deploy liquidity first/);
  });
});
