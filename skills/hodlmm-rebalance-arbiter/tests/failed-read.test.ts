/**
 * A position read that FAILED is never reported as "no position".
 *
 * Run: bun test skills/hodlmm-rebalance-arbiter/tests/failed-read.test.ts
 *
 * Plain version: when the position read timed out or the API answered with an error, this skill said "No HODLMM
 * position found for this wallet ... Deploy liquidity first" under the verdict IN_RANGE. A holder was told to
 * deploy liquidity they already have, while the manual promises "Timeouts are treated as ERROR, DEGRADED".
 *
 * The network is stubbed with what the endpoints send today (read live on 7 December 2026) and with the ways a read
 * fails. The sBTC reserve signal is passed in GREEN, so the position read alone decides the verdict.
 */
import { describe, expect, test } from "bun:test";

const { evaluateArbiter } = await import("../hodlmm-rebalance-arbiter.ts");

const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const ACTIVE = 653;
const GREEN = {
  color: "GREEN", reserve_ratio: 1, score: 100, hodlmm_signal: "GREEN", sbtc_circulating: 4071,
  btc_reserve: 4071, signer_address: null, recommendation: "sBTC fully backed.",
} as never;

/** The bins endpoint leaves out `active_bin_id`. A marker, since `undefined` would take the default. */
const NO_ACTIVE = Symbol("no active bin");

type Answer = { status?: number; body?: unknown; raw?: string; throws?: Error };

function stub(position: Answer, active: unknown): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.includes("/positions/")) {
      if (position.throws) throw position.throws;
      return new Response(position.raw ?? JSON.stringify(position.body ?? {}), {
        status: position.status ?? 200, headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/api/quotes/v1/pools")) {
      // The quotes list carries no active bin here, so only the bins endpoint can supply one.
      return json({ pools: [{ pool_id: "dlmm_1", token_x: "X", token_y: "Y", bin_step: 10 }] });
    }
    if (url.includes("/api/app/v1/pools")) {
      return json({ data: [{ poolId: "dlmm_1", tvlUsd: 367777, volumeUsd1d: 1722441, apr24h: 166.19, binStep: 10,
        tokens: { tokenX: { contract: "X", priceUsd: 67900, decimals: 8, symbol: "sBTC" },
          tokenY: { contract: "Y", priceUsd: 1, decimals: 6, symbol: "USDCx" } } }] });
    }
    if (url.includes("/api/quotes/v1/bins/")) {
      // 67900000000 raw with 8 and 6 decimals is $67,900, the app price above, so slippage cannot colour a result.
      return json(active === NO_ACTIVE ? { bins: [] } : { active_bin_id: active, bins: [{ bin_id: ACTIVE, price: "67900000000" }] });
    }
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

async function arbiterFor(position: Answer, active: unknown = ACTIVE) {
  const restore = stub(position, active);
  try { return await evaluateArbiter(WALLET, "dlmm_1", { reserve: async () => GREEN }); }
  finally { restore(); }
}

/** The person was told the read failed: DEGRADED, saying it could not read, never "no position". */
function saysCouldNotRead(r: Awaited<ReturnType<typeof arbiterFor>>): boolean {
  return r.status === "degraded"
    && r.decision === "DEGRADED"
    && r.signals.bin_guardian.color === "ERROR"
    && /could not read/i.test(r.reason)
    && !/no hodlmm position/i.test(r.reason)
    && !/deploy liquidity/i.test(r.reason);
}

const NO_BINS_404 = { status: 404, body: { detail: `Pool dlmm_1 not found or user ${WALLET} has no pool bins` } };

describe("a position read that failed", () => {
  test("a read that times out says it could not read the position, never deploy liquidity first", async () => {
    const abort = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    const r = await arbiterFor({ throws: abort });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("a read the network refused says it could not read, never no position", async () => {
    const r = await arbiterFor({ throws: new TypeError("fetch failed") });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("a server error from the position endpoint says it could not read, never no position", async () => {
    const r = await arbiterFor({ status: 500, body: { error: "internal" } });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("a 404 that does not say the wallet has no bins says it could not read", async () => {
    const r = await arbiterFor({ status: 404, body: { detail: "Not Found" } });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("an answer in a shape this skill does not recognise says it could not read", async () => {
    const r = await arbiterFor({ body: { positions: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } } });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("a 200 carrying only a detail is not taken as no position", async () => {
    const r = await arbiterFor({ body: { detail: "upstream timeout" } });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("bins whose liquidity figure cannot be read are not an empty wallet", async () => {
    const r = await arbiterFor({ body: { bins: [{ bin_id: 652, liquidityShares: 100 }, { bin_id: ACTIVE, liquidityShares: 5 }] } });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("a bin's total liquidity is never read as the wallet's own", async () => {
    const r = await arbiterFor({ body: { bins: [{ bin_id: ACTIVE, liquidity: "92000000000" }] } });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("held bins whose ids cannot be read are not reported as in range or out of it", async () => {
    const r = await arbiterFor({ body: { bins: [{ bin_id: null, userLiquidity: 100 }, { bin_id: "0x28d", userLiquidity: 100 }] } });
    expect(saysCouldNotRead(r), r.reason).toBe(true);
  });

  test("an unreadable active bin says it could not read, never REBALANCE", async () => {
    const r = await arbiterFor({ body: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } }, NO_ACTIVE);
    expect(saysCouldNotRead(r), r.reason).toBe(true);
    expect(r.decision).not.toBe("REBALANCE");
  });
});

describe("a position read that worked", () => {
  test("a holder in the live shape, in range, is IN_RANGE at the active bin", async () => {
    const r = await arbiterFor({ body: { bins: [
      { bin_id: 652, price: 67800000000, userLiquidity: 228056485 },
      { bin_id: ACTIVE, price: 67900000000, userLiquidity: 251243853 },
    ], meta: { dataSource: "node_map_entry" } } });
    expect(r.status).toBe("ok");
    expect(r.decision).toBe("IN_RANGE");
    expect(r.signals.bin_guardian.in_range).toBe(true);
    expect(r.reason).toMatch(/^Position in range at active bin 653/);
  });

  test("a holder away from the active bin still raises REBALANCE", async () => {
    const r = await arbiterFor({ body: { bins: [{ bin_id: 500, userLiquidity: 100 }, { bin_id: 501, userLiquidity: 100 }] } });
    expect(r.decision).toBe("REBALANCE");
  });

  test("bin 0 is a real bin and is read as one", async () => {
    const r = await arbiterFor({ body: { bins: [{ bin_id: 0, userLiquidity: 100 }] } });
    expect(r.signals.bin_guardian.user_bin_range).toEqual({ min: 0, max: 0, count: 1 });
  });

  test("the endpoint's own no-bins answer is no position", async () => {
    const r = await arbiterFor(NO_BINS_404);
    expect(r.status).toBe("ok");
    expect(r.reason).toBe("No HODLMM position found for this wallet on pool dlmm_1, so there is nothing to rebalance.");
  });

  test("bins that all read zero liquidity are no position", async () => {
    const r = await arbiterFor({ body: { bins: [{ bin_id: 652, userLiquidity: 0 }, { bin_id: ACTIVE, userLiquidity: "0" }] } });
    expect(r.reason).toMatch(/^No HODLMM position found/);
  });
});

/**
 * The whole class, generated: every status against every body, and the network failing outright. The expected
 * outcome is worked out here from the rule, not from the skill. "No position" only for the endpoint's own 404 saying
 * so, or an answer it recognises whose every bin reads zero; a holding only when every figure and every held id can be
 * read; anything else is DEGRADED, saying it could not read.
 */
describe("the class: only a read that worked can say no position", () => {
  const STATUSES = [200, 201, 400, 401, 403, 404, 408, 410, 418, 500, 502, 503, 504];
  const BODIES: Array<{ name: string; raw?: string; body?: unknown }> = [
    { name: "the no-bins detail", body: { detail: `Pool dlmm_1 not found or user ${WALLET} has no pool bins` } },
    { name: "another detail", body: { detail: "Not Found" } },
    { name: "an empty object", body: {} },
    { name: "null", raw: "null" },
    { name: "text that is not JSON", raw: "<html>gateway</html>" },
    { name: "an empty bin list", body: { bins: [] } },
    { name: "a bare empty list", body: [] },
    { name: "zero liquidity", body: { bins: [{ bin_id: ACTIVE, userLiquidity: 0 }] } },
    { name: "a holder in range", body: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } },
    { name: "a holder out of range", body: { bins: [{ bin_id: 500, userLiquidity: 100 }] } },
    { name: "a holder as a bare list", body: [{ bin_id: ACTIVE, userLiquidity: 100 }] },
    { name: "a holder under data", body: { data: [{ bin_id: ACTIVE, userLiquidity: 100 }] } },
    { name: "the old spelling", body: { bins: [{ bin_id: ACTIVE, user_liquidity: "100" }] } },
    { name: "a camelCase id", body: { bins: [{ binId: ACTIVE, userLiquidity: 100 }] } },
    { name: "a string id and a string figure", body: { bins: [{ bin_id: "653", userLiquidity: "100" }] } },
    { name: "the bin's total liquidity only", body: { bins: [{ bin_id: ACTIVE, liquidity: "100" }] } },
    { name: "a share count instead of liquidity", body: { bins: [{ bin_id: ACTIVE, liquidityShares: 100 }] } },
    { name: "a liquidity that is not a number", body: { bins: [{ bin_id: ACTIVE, userLiquidity: { amount: 1 } }] } },
    { name: "an empty liquidity string", body: { bins: [{ bin_id: ACTIVE, userLiquidity: "" }] } },
    { name: "a held bin with no id", body: { bins: [{ bin_id: null, userLiquidity: 100 }] } },
    { name: "a held bin with a hex id", body: { bins: [{ bin_id: "0x28d", userLiquidity: 100 }] } },
    { name: "a zero bin and an unreadable one", body: { bins: [{ bin_id: ACTIVE, userLiquidity: 0 }, { bin_id: 654, liquidity: 5 }] } },
    { name: "bins nested one level too deep", body: { data: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } } },
    { name: "bins that are not a list", body: { bins: "653" } },
    { name: "a bin that is not an object", body: { bins: [653] } },
  ];

  type Outcome = "none" | "held" | "unknown";
  function expected(status: number, b: { body?: unknown; raw?: string }): Outcome {
    const ok = status >= 200 && status < 300;
    const body = b.raw !== undefined ? (() => { try { return JSON.parse(b.raw!); } catch { return undefined; } })() : b.body;
    const obj = typeof body === "object" && body !== null ? body as Record<string, unknown> : null;
    if (status === 404) return /no pool bins/i.test(String(obj?.detail ?? "")) ? "none" : "unknown";
    if (!ok || !obj) return "unknown";
    const list = Array.isArray(obj) ? obj : Array.isArray(obj.bins) ? obj.bins : Array.isArray(obj.data) ? obj.data : null;
    if (!list) return "unknown";
    const bins = (list as unknown[]).map((x) => (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>);
    const liq = bins.map((x) => {
      const v = x.userLiquidity ?? x.user_liquidity;
      if (typeof v === "number") return Number.isFinite(v) ? v : null;
      if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
      return null;
    });
    if (liq.some((v) => v === null)) return "unknown";
    const held = bins.filter((_, i) => (liq[i] as number) > 0);
    if (held.length === 0) return "none";
    const idOk = (id: unknown) => (typeof id === "number" && Number.isInteger(id) && id >= 0)
      || (typeof id === "string" && /^\d+$/.test(id));
    return held.every((x) => idOk(x.bin_id ?? x.binId)) ? "held" : "unknown";
  }

  function outcomeOf(r: Awaited<ReturnType<typeof arbiterFor>>): Outcome | "other" {
    if (saysCouldNotRead(r)) return "unknown";
    const g = r.signals.bin_guardian;
    if (r.status === "ok" && g.in_range === null && r.reason === "No HODLMM position found for this wallet on pool dlmm_1, so there is nothing to rebalance.") return "none";
    if (r.status === "ok" && typeof g.in_range === "boolean" && !/no hodlmm position/i.test(r.reason)) return "held";
    return "other";
  }

  test("every status against every body gives the outcome the rule says", async () => {
    const wrong: string[] = [];
    let cases = 0;
    for (const status of STATUSES) {
      for (const b of BODIES) {
        cases++;
        const want = expected(status, b);
        const got = outcomeOf(await arbiterFor({ status, body: b.body, raw: b.raw }));
        if (got !== want) wrong.push(`${status} with ${b.name}: wanted ${want}, got ${got}`);
      }
    }
    expect(cases).toBe(STATUSES.length * BODIES.length);
    expect(wrong).toEqual([]);
  });

  test("a network that fails in any way is could not read", async () => {
    const failures = [
      new TypeError("fetch failed"),
      Object.assign(new Error("The operation was aborted."), { name: "AbortError" }),
      Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      new Error("ECONNRESET"),
    ];
    for (const e of failures) {
      const r = await arbiterFor({ throws: e });
      expect(saysCouldNotRead(r), `${e.name}: ${r.reason}`).toBe(true);
    }
  });

  test("an active bin that is not a readable id is could not read, whatever the position", async () => {
    for (const active of [NO_ACTIVE, null, "", "0x28d", -1, 1.5, "653a"]) {
      for (const position of [NO_BINS_404, { body: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } }]) {
        const r = await arbiterFor(position, active);
        expect(saysCouldNotRead(r), `active ${String(active)}: ${r.reason}`).toBe(true);
      }
    }
  });
});
