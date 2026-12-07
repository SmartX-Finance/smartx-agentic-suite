/**
 * A position read that FAILED is never reported as "no position".
 *
 * Run: bun test skills/hodlmm-emergency-exit/tests/failed-read.test.ts
 *
 * Plain version: when the position read timed out, or the API answered with an error, this skill said
 * "No HODLMM position found" and HOLD. A person holding liquidity was told they hold none, with a calm
 * verdict, while the manual promises "Never returns a false HOLD when data is unavailable". It also read
 * only the old liquidity field name, so a real holder was told the same thing on a read that worked.
 *
 * The network is stubbed with what the endpoints send today (read live on 7 December 2026: `bin_id` numbers,
 * `userLiquidity`, and a 404 whose `detail` says "has no pool bins" for a wallet with none) and with the ways
 * a read fails. The reserve audit is passed in GREEN, so the position read alone decides what is said.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Before the import: the skill keeps a state file under HOME, and a test must never write the real one.
// One HOME for every test file of this skill: run together they share one loaded module, which fixed its state
// path from whichever HOME it saw first, so each file must clear that same file.
process.env.HOME = process.env.EMERGENCY_EXIT_TEST_HOME ??= mkdtempSync(join(tmpdir(), "emergency-exit-test-"));
const STATE = join(process.env.HOME, ".hodlmm-emergency-exit-state.json");

const { evaluateExit } = await import("../hodlmm-emergency-exit.ts");

const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const ACTIVE = 653;
const GREEN = {
  status: "healthy", score: 100, risk_level: "low", hodlmm_signal: "GREEN", reserve_ratio: 1,
  breakdown: null, recommendation: "fully backed", alert: false,
} as never;

/** What the positions endpoint does in one case: answer, or fail before answering. */
type Answer = { status?: number; body?: unknown; raw?: string; throws?: Error };

function stub(position: Answer, active: unknown = ACTIVE): () => void {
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
    if (url.includes("/api/app/v1/pools")) {
      return json({ data: [{ poolId: "dlmm_1", tvlUsd: 367777, volumeUsd1d: 1722441 }] });
    }
    if (url.includes("/api/quotes/v1/bins/")) return json(active === NO_ACTIVE ? {} : { active_bin_id: active });
    if (url.includes("/v2/fees/transfer")) return json(6);
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

async function exitFor(position: Answer, active: unknown = ACTIVE, audit: unknown = GREEN, poolId = "dlmm_1") {
  const restore = stub(position, active);
  try { return await evaluateExit({ wallet: WALLET, poolId }, { audit: async () => audit as never }); }
  finally { restore(); }
}

const RED = {
  status: "critical", score: 20, risk_level: "high", hodlmm_signal: "RED", reserve_ratio: 0.82,
  breakdown: null, recommendation: "under backed", alert: true,
} as never;

/**
 * The person was told the read failed: an error, saying so, and never "no position" or a calm HOLD. Nor an exit of
 * any kind, triggered or to "treat as": nothing was measured, so the decision is ERROR.
 */
function saysCouldNotRead(r: Awaited<ReturnType<typeof exitFor>>): boolean {
  return r.status === "error"
    && /could not read/i.test(r.action)
    && !/no hodlmm position/i.test(r.action)
    && !/\bEXIT\b/i.test(r.action)
    && r.decision === "ERROR"
    && r.data.position_check === null;
}

/** The bins endpoint leaves out `active_bin_id` altogether. A marker, since `undefined` would take the default. */
const NO_ACTIVE = Symbol("no active bin");

const NO_BINS_404 = { status: 404, body: { detail: `Pool dlmm_1 not found or user ${WALLET} has no pool bins` } };

beforeEach(() => { rmSync(STATE, { force: true }); });

describe("a position read that failed", () => {
  test("a read that times out says it could not read the position, never no position", async () => {
    const abort = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    const r = await exitFor({ throws: abort });
    expect(saysCouldNotRead(r), r.action).toBe(true);
  });

  test("a read the network refused says it could not read, never no position", async () => {
    const r = await exitFor({ throws: new TypeError("fetch failed") });
    expect(saysCouldNotRead(r), r.action).toBe(true);
  });

  test("a server error from the position endpoint says it could not read, never no position", async () => {
    const r = await exitFor({ status: 500, body: { error: "internal" } });
    expect(saysCouldNotRead(r), r.action).toBe(true);
  });

  test("a rate limit that lasts past the one retry says it could not read, never no position", async () => {
    const r = await exitFor({ status: 429, body: {} });
    expect(saysCouldNotRead(r), r.action).toBe(true);
  });

  test("a 404 that does not say the wallet has no bins says it could not read, never no position", async () => {
    const r = await exitFor({ status: 404, body: { detail: "Not Found" } });
    expect(saysCouldNotRead(r), r.action).toBe(true);
  });

  test("an answer in a shape this skill does not recognise says it could not read", async () => {
    const r = await exitFor({ body: { data: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } } });
    expect(saysCouldNotRead(r), r.action).toBe(true);
  });

  test("bins whose liquidity figure cannot be read are not an empty wallet", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: 652, liquidity: 100 }, { bin_id: ACTIVE, liquidity: 5 }] } });
    expect(saysCouldNotRead(r), r.action).toBe(true);
  });

  test("held bins whose ids cannot be read are not reported as in range or out of it", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: null, userLiquidity: 100 }, { bin_id: "0x28d", userLiquidity: 100 }] } });
    expect(saysCouldNotRead(r), r.action).toBe(true);
  });

  test("an unreadable active bin says it could not read, never that the bins are out of range", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } }, NO_ACTIVE);
    expect(saysCouldNotRead(r), r.action).toBe(true);
    expect(r.action).not.toMatch(/out of range/i);
  });
});

describe("a position read that worked", () => {
  test("a holder in the shape the endpoint sends today (userLiquidity) is seen holding a position", async () => {
    const r = await exitFor({ body: { bins: [
      { bin_id: 652, price: 67800000000, userLiquidity: 228056485 },
      { bin_id: ACTIVE, price: 67900000000, userLiquidity: 251243853 },
    ], meta: { dataSource: "node_map_entry" } } });
    expect(r.status).toBe("success");
    expect(r.data.position_check?.has_position).toBe(true);
    expect(r.data.position_check?.in_range).toBe(true);
    expect(r.action).not.toMatch(/no hodlmm position/i);
  });

  test("the older snake_case spelling is still read", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: ACTIVE, user_liquidity: "500" }] } });
    expect(r.data.position_check?.has_position).toBe(true);
  });

  test("a holder whose bins sit away from the active bin is warned, not told they hold nothing", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: 500, userLiquidity: 100 }] } });
    expect(r.decision).toBe("WARN");
    expect(r.data.position_check?.in_range).toBe(false);
  });

  test("the endpoint's own no-bins answer is no position", async () => {
    const r = await exitFor(NO_BINS_404);
    expect(r.status).toBe("success");
    expect(r.action).toBe("HOLD, No HODLMM position found.");
    expect(r.data.position_check?.has_position).toBe(false);
  });

  test("a bin with a negative liquidity figure is not read as no position: the read is said to have failed", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: ACTIVE, userLiquidity: -228056485 }] } });
    expect(saysCouldNotRead(r), r.action).toBe(true);
    expect(r.action).toMatch(/negative/);
  });

  test("an active bin in a gap between held bins is never called in range or safe", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: ACTIVE - 3, userLiquidity: 100 }, { bin_id: ACTIVE + 3, userLiquidity: 100 }] } });
    expect(r.data.position_check?.in_range).toBe(false);
    expect(r.decision).toBe("WARN");
    expect(r.action).not.toMatch(/in range|Position safe/i);
    expect(r.action).toMatch(/gap between your bins/);
  });

  test("bins that all read zero liquidity are no position", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: 652, userLiquidity: 0 }, { bin_id: ACTIVE, userLiquidity: "0" }] } });
    expect(r.action).toBe("HOLD, No HODLMM position found.");
  });
});

/**
 * The whole class, generated: every status the endpoint might answer with, against every body shape, and the
 * network failing outright. The expected outcome is worked out here from the rule, not from the skill: "no
 * position" only for the endpoint's own 404 saying so, or an answer it recognises whose every bin reads zero.
 * A holding only when every bin's figure and every held bin's id can be read. Anything else is "could not read".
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
    { name: "zero liquidity", body: { bins: [{ bin_id: ACTIVE, userLiquidity: 0 }] } },
    { name: "a holder in range", body: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } },
    { name: "a holder out of range", body: { bins: [{ bin_id: 500, userLiquidity: 100 }] } },
    { name: "the old spelling", body: { bins: [{ bin_id: ACTIVE, user_liquidity: "100" }] } },
    { name: "an unknown liquidity name", body: { bins: [{ bin_id: ACTIVE, liquidity: 100 }] } },
    { name: "a share count instead of liquidity", body: { bins: [{ bin_id: ACTIVE, liquidityShares: 100 }] } },
    { name: "an amount instead of liquidity", body: { bins: [{ bin_id: ACTIVE, amount: 100 }] } },
    { name: "a bin that is not an object", body: { bins: [653] } },
    { name: "a string id and a string figure", body: { bins: [{ bin_id: "653", userLiquidity: "100" }] } },
    { name: "a liquidity that is not a number", body: { bins: [{ bin_id: ACTIVE, userLiquidity: { amount: 1 } }] } },
    { name: "an empty liquidity string", body: { bins: [{ bin_id: ACTIVE, userLiquidity: "" }] } },
    { name: "a held bin with no id", body: { bins: [{ bin_id: null, userLiquidity: 100 }] } },
    { name: "a zero bin and an unreadable one", body: { bins: [{ bin_id: ACTIVE, userLiquidity: 0 }, { bin_id: 654, liquidity: 5 }] } },
    { name: "bins nested one level too deep", body: { data: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } } },
    { name: "bins that are not a list", body: { bins: "653" } },
    { name: "a negative liquidity", body: { bins: [{ bin_id: ACTIVE, userLiquidity: -100 }] } },
    { name: "a negative liquidity as text", body: { bins: [{ bin_id: ACTIVE, userLiquidity: "-5" }] } },
    { name: "a held bin beside a negative one", body: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }, { bin_id: 654, userLiquidity: -1 }] } },
  ];

  type Outcome = "none" | "held" | "unknown";
  function expected(status: number, b: { body?: unknown; raw?: string }): Outcome {
    const ok = status >= 200 && status < 300;
    const body = b.raw !== undefined ? (() => { try { return JSON.parse(b.raw!); } catch { return undefined; } })() : b.body;
    const obj = typeof body === "object" && body !== null ? body as Record<string, unknown> : null;
    if (status === 404) return /no pool bins/i.test(String(obj?.detail ?? "")) ? "none" : "unknown";
    if (!ok || !obj || !Array.isArray(obj.bins)) return "unknown";
    const bins = (obj.bins as unknown[]).map((x) => (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>);
    const liq = bins.map((x) => {
      const v = x.userLiquidity ?? x.user_liquidity;
      if (typeof v === "number") return Number.isFinite(v) ? v : null;
      if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
      return null;
    });
    // No holding is below zero, so a negative figure is a read this skill cannot trust, not an empty bin.
    if (liq.some((v) => v === null || v < 0)) return "unknown";
    const held = bins.filter((_, i) => (liq[i] as number) > 0);
    if (held.length === 0) return "none";
    const idOk = (id: unknown) => (typeof id === "number" && Number.isInteger(id) && id >= 0)
      || (typeof id === "string" && /^\d+$/.test(id));
    return held.every((x) => idOk(x.bin_id)) ? "held" : "unknown";
  }

  function outcomeOf(r: Awaited<ReturnType<typeof exitFor>>): Outcome | "other" {
    if (saysCouldNotRead(r)) return "unknown";
    if (r.status === "success" && r.data.position_check?.has_position === false && r.action === "HOLD, No HODLMM position found.") return "none";
    if (r.status === "success" && r.data.position_check?.has_position === true && !/no hodlmm position/i.test(r.action)) return "held";
    return "other";
  }

  test("every status against every body gives the outcome the rule says", async () => {
    const wrong: string[] = [];
    let cases = 0;
    for (const status of STATUSES) {
      for (const b of BODIES) {
        rmSync(STATE, { force: true });
        cases++;
        const want = expected(status, b);
        const got = outcomeOf(await exitFor({ status, body: b.body, raw: b.raw }));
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
      const r = await exitFor({ throws: e });
      expect(saysCouldNotRead(r), `${e.name}: ${r.action}`).toBe(true);
    }
  });

  test("an active bin that is not a readable id is could not read, whatever the position", async () => {
    for (const active of [NO_ACTIVE, null, "", "0x28d", -1, 1.5, "653a"]) {
      for (const position of [NO_BINS_404, { body: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } }]) {
        rmSync(STATE, { force: true });
        const r = await exitFor(position, active);
        expect(saysCouldNotRead(r), `active ${String(active)}: ${r.action}`).toBe(true);
      }
    }
  });
});

describe("what the verdict says beside the reserve and the pool", () => {
  test("a RED reserve with no position is never an exit 'triggered': there is nothing to withdraw, and it says so", async () => {
    const r = await exitFor(NO_BINS_404, ACTIVE, RED);
    expect(r.decision).toBe("EXIT");
    expect(r.action).not.toMatch(/Exit Triggered/i);
    expect(r.action).toMatch(/nothing to withdraw/);
    expect(r.action).toMatch(/Do not add liquidity/);
    expect(r.data.confirm_required).toBe(false);
    expect(r.data.mcp_commands).toEqual([]);
  });

  test("a RED reserve with a position is still an exit, and still needs --confirm", async () => {
    const r = await exitFor({ body: { bins: [{ bin_id: ACTIVE, userLiquidity: 100 }] } }, ACTIVE, RED);
    expect(r.decision).toBe("EXIT");
    expect(r.action).toMatch(/--confirm flag required/);
    expect(r.data.confirm_required).toBe(true);
  });

  test("the endpoint's no-bins answer, which also covers a pool it does not know, is no position only for a pool in Bitflow's list", async () => {
    // The positions endpoint answers "Pool X not found or user Y has no pool bins" for both. The pool list is read
    // first, so a pool missing from it is an error, never "No HODLMM position found".
    const r = await exitFor({ status: 404, body: { detail: `Pool dlmm_99 not found or user ${WALLET} has no pool bins` } }, ACTIVE, GREEN, "dlmm_99");
    expect(r.status).toBe("error");
    expect(r.decision).toBe("ERROR");
    expect(r.action).not.toMatch(/no hodlmm position/i);
  });
});
