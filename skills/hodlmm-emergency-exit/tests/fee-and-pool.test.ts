/**
 * The exit never states a fee or a pool figure it did not read.
 *
 * Run: bun test skills/hodlmm-emergency-exit/tests/fee-and-pool.test.ts
 *
 * Plain version, both read live on 7 December 2026:
 *
 * - Hiro's `/v2/fees/transfer` answers with a bare number, the network fee RATE in microSTX per byte (it was `1`).
 *   The skill read it as an object with a `fee` field, found none, and reported `gas_estimated_stx: 0.0002`, a 200
 *   microSTX default, on every exit. That figure reaches MB in the run result. A rate is not a total, and the total
 *   is set when the transaction is built, so the skill now gives the rate it read and says the total is not
 *   estimated here; when the rate cannot be read it says that.
 * - Bitflow's pool list gives `tokens` as an object, `{tokenX, tokenY}`, and the 24 hour APR as `apr24h` (141.52 on
 *   dlmm_1). The skill read `tokens[0]` and `apr1d`, so the price and decimals fell to 0, 8 and 6, and the doctor
 *   printed "APR=0.0%" for a pool earning 141.52%.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The same HOME as the skill's other test files: run together they share one loaded module and its state path.
process.env.HOME = process.env.EMERGENCY_EXIT_TEST_HOME ??= mkdtempSync(join(tmpdir(), "emergency-exit-test-"));
const STATE = join(process.env.HOME, ".hodlmm-emergency-exit-state.json");
const exit = await import("../hodlmm-emergency-exit.ts") as unknown as Record<string, Function>;

const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const RED = {
  status: "critical", score: 0, risk_level: "high", hodlmm_signal: "RED", reserve_ratio: 0.9,
  breakdown: null, recommendation: "under backed", alert: true,
} as never;

/** dlmm_1 as Bitflow's pool list sent it on 7 December 2026, cut to the fields read here. */
const LIVE_POOL = {
  poolId: "dlmm_1", tvlUsd: 57700.14, volumeUsd1d: 330123.39, apr24h: 141.52,
  tokens: {
    tokenX: { contract: "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token", symbol: "sBTC", decimals: 8, priceUsd: 47249.0 },
    tokenY: { contract: "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx", symbol: "USDCx", decimals: 6, priceUsd: 1.0 },
  },
};

/** How the fee endpoint answers: an HTTP status, a dropped connection, or a JSON body. */
type FeeAnswer = { status?: number; throws?: boolean; body?: unknown; raw?: string };

function stub(fee: FeeAnswer, pool: unknown = LIVE_POOL): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.includes("/positions/")) return json({ bins: [{ bin_id: 650, userLiquidity: 1000 }, { bin_id: 660, userLiquidity: 2000 }] });
    if (url.includes("/api/app/v1/pools")) return json({ data: [pool] });
    if (url.includes("/api/quotes/v1/bins/")) return json({ active_bin_id: 653 });
    if (url.includes("/v2/fees/transfer")) {
      if (fee.throws) throw new Error("socket hang up");
      return new Response(fee.raw ?? JSON.stringify(fee.body), { status: fee.status ?? 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

async function exitWith(fee: FeeAnswer) {
  // Each exit starts clean: a confirmed exit starts a 30 minute cooldown, which would block the next one.
  rmSync(STATE, { force: true });
  const restore = stub(fee);
  try { return await exit.evaluateExit({ wallet: WALLET, poolId: "dlmm_1", confirm: true }, { audit: async () => RED }); }
  finally { restore(); }
}

describe("the fee an exit reports", () => {
  test("an exit is never given a made-up fee: the live rate of 1 microSTX per byte is reported as a rate, with no 0.0002 STX total", async () => {
    const r = await exitWith({ body: 1 });
    expect(r.decision).toBe("EXIT");
    expect(r.data.gas_fee_rate_ustx_per_byte).toBe(1);
    expect(r.data.gas_estimated_stx).toBeNull();
    expect(r.data.gas_note).toMatch(/1 microSTX per byte/);
    expect(r.data.gas_note).toMatch(/not estimated/i);
    expect(JSON.stringify(r)).not.toMatch(/0\.0002/);
  });

  test("when the fee rate cannot be read, the exit says so plainly and still gives the person their way out", async () => {
    const r = await exitWith({ status: 500, body: { error: "down" } });
    expect(r.status).not.toBe("error");
    expect(r.decision).toBe("EXIT");
    expect(r.data.gas_fee_rate_ustx_per_byte).toBeNull();
    expect(r.data.gas_estimated_stx).toBeNull();
    expect(r.data.gas_note).toMatch(/could not be read/i);
    expect(r.data.mcp_commands.length).toBeGreaterThan(0);
  });
});

describe("the class: every answer the fee endpoint can give", () => {
  test("the rate is the number sent, only when it is a positive number; anything else is 'could not be read', never a default", async () => {
    const CASES: Array<[string, FeeAnswer, number | null]> = [
      ["live rate 1", { body: 1 }, 1],
      ["rate 6", { body: 6 }, 6],
      ["rate 418", { body: 418 }, 418],
      ["rate 0.5", { body: 0.5 }, 0.5],
      ["zero", { body: 0 }, null],
      ["negative", { body: -1 }, null],
      ["a string", { body: "1" }, null],
      ["null", { body: null }, null],
      ["an object with fee", { body: { fee: 200 } }, null],
      ["an empty object", { body: {} }, null],
      ["an array", { body: [1] }, null],
      ["not JSON", { raw: "rate limited" }, null],
      ["HTTP 500", { status: 500, body: 1 }, null],
      ["HTTP 429", { status: 429, body: 1 }, null],
      ["HTTP 404", { status: 404, body: 1 }, null],
      ["connection dropped", { throws: true }, null],
    ];
    const wrong: string[] = [];
    for (const [name, answer, want] of CASES) {
      const r = await exitWith(answer);
      const d = r.data;
      if (r.status === "error") wrong.push(`${name}: the exit errored (${r.error})`);
      if (d.gas_fee_rate_ustx_per_byte !== want) wrong.push(`${name}: rate ${d.gas_fee_rate_ustx_per_byte}, wanted ${want}`);
      if (d.gas_estimated_stx !== null) wrong.push(`${name}: a total of ${d.gas_estimated_stx} STX was stated`);
      if (want === null && !/could not be read/i.test(d.gas_note ?? "")) wrong.push(`${name}: note "${d.gas_note}"`);
      if (want !== null && !new RegExp(`${want} microSTX per byte`).test(d.gas_note ?? "")) wrong.push(`${name}: note "${d.gas_note}"`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);
});

describe("the pool figures the skill reads", () => {
  test("the doctor never shows APR 0% for a pool earning 141.52%: the live shape is read", async () => {
    expect(typeof exit.fetchPoolInfo).toBe("function");
    expect(typeof exit.describePool).toBe("function");
    const restore = stub({ body: 1 });
    try {
      const pool = await exit.fetchPoolInfo("dlmm_1");
      expect(pool).toMatchObject({ token_x_price: 47249, token_x_decimals: 8, token_y_decimals: 6, apr_24h: 141.52, liquidity_usd: 57700.14, volume_24h_usd: 330123.39 });
      expect(exit.describePool(pool)).toMatch(/APR=141\.5%/);
    } finally { restore(); }
  });

  test("the class: a figure missing or malformed in the pool list is said to be not read, never 0 or a guessed decimals", async () => {
    const VARIANTS: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["live shape", {}, { token_x_price: 47249, token_x_decimals: 8, token_y_decimals: 6, apr_24h: 141.52 }],
      ["tokens as the old list", { tokens: [LIVE_POOL.tokens.tokenX, LIVE_POOL.tokens.tokenY] }, { token_x_price: 47249, token_x_decimals: 8, token_y_decimals: 6 }],
      ["no tokens", { tokens: undefined }, { token_x_price: null, token_x_decimals: null, token_y_decimals: null }],
      ["tokens null", { tokens: null }, { token_x_price: null, token_x_decimals: null, token_y_decimals: null }],
      ["no price", { tokens: { tokenX: { decimals: 8 }, tokenY: { decimals: 6 } } }, { token_x_price: null, token_x_decimals: 8, token_y_decimals: 6 }],
      ["price zero", { tokens: { tokenX: { decimals: 8, priceUsd: 0 }, tokenY: { decimals: 6 } } }, { token_x_price: null }],
      ["price a string", { tokens: { tokenX: { decimals: 8, priceUsd: "47249" }, tokenY: { decimals: 6 } } }, { token_x_price: null }],
      ["decimals a string", { tokens: { tokenX: { decimals: "8", priceUsd: 1 }, tokenY: { decimals: 6.5 } } }, { token_x_decimals: null, token_y_decimals: null }],
      ["no apr24h", { apr24h: undefined }, { apr_24h: null }],
      ["apr as the old field", { apr24h: undefined, apr1d: 12.5 }, { apr_24h: null }],
      ["apr a string", { apr24h: "141.52" }, { apr_24h: null }],
      ["apr zero", { apr24h: 0 }, { apr_24h: 0 }],
      ["no tvl or volume", { tvlUsd: undefined, volumeUsd1d: undefined }, { liquidity_usd: null, volume_24h_usd: null }],
    ];
    const wrong: string[] = [];
    for (const [name, change, want] of VARIANTS) {
      const restore = stub({ body: 1 }, { ...LIVE_POOL, ...change });
      try {
        const pool = await exit.fetchPoolInfo("dlmm_1");
        for (const [k, v] of Object.entries(want)) if (pool[k] !== v) wrong.push(`${name}: ${k} ${pool[k]}, wanted ${v}`);
        const said = exit.describePool(pool) as string;
        if (pool.apr_24h === null && !/APR not read/.test(said)) wrong.push(`${name}: doctor says "${said}"`);
        if (pool.liquidity_usd === null && !/TVL not read/.test(said)) wrong.push(`${name}: doctor says "${said}"`);
        if (/APR=0\.0%/.test(said) && pool.apr_24h !== 0) wrong.push(`${name}: doctor says "${said}"`);
      } finally { restore(); }
    }
    expect(wrong).toEqual([]);
  });
});
