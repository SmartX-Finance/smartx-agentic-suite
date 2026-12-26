/**
 * How long a position has been out of range is kept for each wallet and pool, never one time for all of them.
 *
 * Run: bun test skills/hodlmm-emergency-exit/tests/out-of-range-per-pair.test.ts
 *
 * Plain version: the skill kept a single "out of range since" time in its state file. A wallet out of range in one
 * pool for three hours made a second pool, or a second wallet, read "out of range for 3.0h" on its first look, past
 * the two hour grace, and a withdrawal was prepared for a position nobody had watched for a minute. Now the time is
 * kept under "<wallet>/<pool id>", and read, set and cleared only for the pair being looked at. A state file from
 * before (a bare time, or null), a broken one, a time that does not parse and a time in the future all count as no
 * time for that pair: never an exit, never a crash.
 *
 * The reserve is passed in GREEN, so the range alone decides. The 30 minute cooldown is one for all exits, as the
 * manual says, and is not changed here.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The same HOME as the skill's other test files: run together they share one loaded module and its state path.
process.env.HOME = process.env.EMERGENCY_EXIT_TEST_HOME ??= mkdtempSync(join(tmpdir(), "emergency-exit-test-"));
const STATE = join(process.env.HOME, ".hodlmm-emergency-exit-state.json");
const { evaluateExit } = await import("../hodlmm-emergency-exit.ts");

const A = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const B = "SP219TWC8G12CSX5AB093127NC82KYQWEH8ADD1AY";
const ACTIVE = 653;
const GREEN = {
  status: "ok", score: 100, risk_level: "low", hodlmm_signal: "GREEN", reserve_ratio: 1,
  breakdown: null, recommendation: "sBTC is fully backed.", alert: false,
} as never;

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const key = (wallet: string, pool: string) => `${wallet}/${pool}`;
const blank = { last_exit_at: null, last_exit_reason: null, last_exit_pool: null, total_exits: 0 };
const keep = (times: unknown) => writeFileSync(STATE, JSON.stringify({ ...blank, out_of_range_since: times }));
const kept = () => JSON.parse(readFileSync(STATE, "utf8")) as { out_of_range_since: Record<string, string>; total_exits: number };

/** Every wallet holds bin 500 or the active bin in every pool, as `inRange` says for the pair asked about. */
async function look(wallet: string, pool: string, inRange = false, confirm = false) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/positions/")) return Response.json({ bins: [{ bin_id: inRange ? ACTIVE : 500, userLiquidity: 100 }] });
    if (url.includes("/api/app/v1/pools")) return Response.json({ data: ["dlmm_1", "dlmm_3"].map((poolId) => ({ poolId, tvlUsd: 367777, volumeUsd1d: 1722441 })) });
    if (url.includes("/api/quotes/v1/bins/")) return Response.json({ active_bin_id: ACTIVE });
    if (url.includes("/v2/fees/transfer")) return Response.json(6);
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  try { return await evaluateExit({ wallet, poolId: pool, confirm }, { audit: async () => GREEN }); }
  finally { globalThis.fetch = original; }
}

beforeEach(() => { rmSync(STATE, { force: true }); });

describe("one out-of-range time for each wallet and pool", () => {
  test("the real case still works: the same pair out of range for three hours answers EXIT", async () => {
    keep({ [key(A, "dlmm_1")]: hoursAgo(3) });
    const r = await look(A, "dlmm_1");
    expect(r.decision).toBe("EXIT");
    expect(r.data.exit_reason).toStartWith("Bins out of range for 3.0h (>2h grace).");
    expect(r.data.out_of_range_hours).toBe(3);
  });

  test("two pools of one wallet: three hours out in one pool is not three hours out in the other", async () => {
    const since = hoursAgo(3);
    keep({ [key(A, "dlmm_1")]: since });
    const other = await look(A, "dlmm_3");
    expect([other.decision, other.status]).toEqual(["WARN", "success"]);
    expect(other.data.exit_reason).toStartWith("Bins out of range for 0.0h (grace: 2h). Monitoring.");
    expect(other.data.out_of_range_hours).toBe(0);
    expect(other.data.mcp_commands).toEqual([]);
    // The second pool got its own time, starting now, and the first pool's time was not touched.
    expect(Object.keys(kept().out_of_range_since).sort()).toEqual([key(A, "dlmm_1"), key(A, "dlmm_3")]);
    expect(kept().out_of_range_since[key(A, "dlmm_1")]).toBe(since);
    expect((await look(A, "dlmm_1")).decision).toBe("EXIT");
  });

  test("two wallets in one pool: one wallet's three hours are not the other's", async () => {
    const since = hoursAgo(3);
    keep({ [key(A, "dlmm_1")]: since });
    const other = await look(B, "dlmm_1");
    expect(other.decision).toBe("WARN");
    expect(other.data.exit_reason).toStartWith("Bins out of range for 0.0h");
    expect(kept().out_of_range_since[key(A, "dlmm_1")]).toBe(since);
    expect(Date.now() - new Date(kept().out_of_range_since[key(B, "dlmm_1")]).getTime()).toBeLessThan(60_000);
    expect((await look(A, "dlmm_1")).decision).toBe("EXIT");
  });

  test("one pair back in range clears its own time and leaves the other's alone", async () => {
    const since = hoursAgo(3);
    keep({ [key(A, "dlmm_1")]: since, [key(A, "dlmm_3")]: since, [key(B, "dlmm_1")]: since });
    expect((await look(A, "dlmm_1", true)).decision).toBe("HOLD");
    expect(kept().out_of_range_since).toEqual({ [key(A, "dlmm_3")]: since, [key(B, "dlmm_1")]: since });
    expect((await look(A, "dlmm_3")).decision).toBe("EXIT");
    expect((await look(B, "dlmm_1")).decision).toBe("EXIT");
  });

  test("a confirmed exit clears its own pair's time and no other, and the one cooldown still covers every exit", async () => {
    const since = hoursAgo(3);
    keep({ [key(A, "dlmm_1")]: since, [key(B, "dlmm_1")]: since });
    const out = await look(A, "dlmm_1", false, true);
    expect([out.status, out.decision, out.data.mcp_commands.length]).toEqual(["success", "EXIT", 1]);
    expect(kept().out_of_range_since).toEqual({ [key(B, "dlmm_1")]: since });
    expect(kept().total_exits).toBe(1);
    // The other wallet is still three hours out: still an exit, held by the shared cooldown as the manual says.
    const next = await look(B, "dlmm_1", false, true);
    expect([next.status, next.decision]).toEqual(["blocked", "EXIT"]);
    expect(next.data.refusal_reasons[0]).toMatch(/^Exit cooldown active/);
  });
});

describe("a state file that holds no readable time for the pair is no time, never an exit and never a crash", () => {
  const pair = key(A, "dlmm_1");
  const files: [string, string][] = [
    ["an old file with a bare time three hours ago", JSON.stringify({ ...blank, out_of_range_since: hoursAgo(3) })],
    ["an old file with null", JSON.stringify({ ...blank, out_of_range_since: null })],
    ["a file with no such field", JSON.stringify(blank)],
    ["a list where the record should be", JSON.stringify({ ...blank, out_of_range_since: [hoursAgo(3)] })],
    ["a number where the record should be", JSON.stringify({ ...blank, out_of_range_since: 1765000000000 })],
    ["the pair's time a number", JSON.stringify({ ...blank, out_of_range_since: { [pair]: Date.now() - 3 * 3_600_000 } })],
    ["the pair's time an object", JSON.stringify({ ...blank, out_of_range_since: { [pair]: { at: hoursAgo(3) } } })],
    ["the pair's time not a time", JSON.stringify({ ...blank, out_of_range_since: { [pair]: "three hours ago" } })],
    ["the pair's time an empty string", JSON.stringify({ ...blank, out_of_range_since: { [pair]: "" } })],
    ["the pair's time in the future", JSON.stringify({ ...blank, out_of_range_since: { [pair]: hoursAgo(-3) } })],
    ["a file that is not JSON", "{ out_of_range"],
    ["an empty file", ""],
    ["a file holding null", "null"],
    ["a file holding a list", "[]"],
    ["a file holding a number", "42"],
    ["a file holding a bare time", JSON.stringify(hoursAgo(3))],
  ];

  test("out of range on such a file: a warning that starts the clock now, with nothing built", async () => {
    const wrong: string[] = [];
    for (const [name, text] of files) {
      writeFileSync(STATE, text);
      const r = await look(A, "dlmm_1");
      if (r.status !== "success" || r.decision !== "WARN") wrong.push(`${name}: ${r.status} ${r.decision} ("${r.action}")`);
      if (!String(r.data.exit_reason).startsWith("Bins out of range for 0.0h")) wrong.push(`${name}: "${r.data.exit_reason}"`);
      if (r.data.mcp_commands.length !== 0) wrong.push(`${name}: a withdrawal was built`);
      if (r.data.out_of_range_hours !== 0) wrong.push(`${name}: out_of_range_hours ${r.data.out_of_range_hours}`);
      // The file now holds a record with this pair's time, set now.
      const now = kept().out_of_range_since;
      if (typeof now !== "object" || now === null || Array.isArray(now) || !(Date.now() - new Date(now[pair]).getTime() < 60_000)) wrong.push(`${name}: left as ${JSON.stringify(now)}`);
    }
    expect(wrong).toEqual([]);
  });

  test("in range on such a file: a calm HOLD", async () => {
    const wrong: string[] = [];
    for (const [name, text] of files) {
      writeFileSync(STATE, text);
      const r = await look(A, "dlmm_1", true);
      if (r.status !== "success" || r.decision !== "HOLD" || r.data.out_of_range_hours !== null) wrong.push(`${name}: ${r.status} ${r.decision} ${r.data.out_of_range_hours}`);
    }
    expect(wrong).toEqual([]);
  });

  test("an old file's bare time never ripens: looked at again past the grace, the pair's own new time decides", async () => {
    writeFileSync(STATE, JSON.stringify({ ...blank, out_of_range_since: hoursAgo(3) }));
    expect((await look(A, "dlmm_1")).decision).toBe("WARN");
    expect((await look(A, "dlmm_1")).decision).toBe("WARN");
    expect(existsSync(STATE)).toBe(true);
    // Only once this pair's own time is over two hours old is it an exit.
    keep({ ...kept().out_of_range_since, [pair]: hoursAgo(2.5) });
    expect((await look(A, "dlmm_1")).decision).toBe("EXIT");
  });
});
