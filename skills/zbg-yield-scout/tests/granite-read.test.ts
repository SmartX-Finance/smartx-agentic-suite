/**
 * A position read that failed is never "no position", and a Granite supply is seen where it is held.
 *
 * Run: bun test skills/zbg-yield-scout/tests/granite-read.test.ts
 *
 * Plain version: the scout looked for a Granite supply inside `state-v1.get-user-position`, which holds LOANS
 * (borrowed amount, collateral, debt shares) and never supply shares. So every Granite supplier was told "No supply
 * position on Granite": a wallet read on 7 December 2026 held about 2,650 Granite LP shares (`state-v1.get-balance`)
 * and its `get-user-position` was `none`. A read that failed or came back not okay said the same, and the report's
 * liquidation row said "N/A (no position)" on every run. A supply is the LP token, read with `get-balance`.
 *
 * The class test drives each protocol's position reads through every way a read can come back, as the scout's
 * own Stacks call hands them on: a status other than 200 throws, anything else is the body as sent.
 */
import { describe, expect, test } from "bun:test";
import * as scout from "../zbg-yield-scout.ts";

const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const SCOUT = new URL("../zbg-yield-scout.ts", import.meta.url).pathname;
const hex16 = (n: bigint) => n.toString(16).padStart(32, "0");
const okUint = (n: bigint) => "0x0701" + hex16(n);
const errUint = (n: bigint) => "0x0801" + hex16(n);
const asciiHex = (s: string) => Buffer.from(s, "ascii").toString("hex");
const tuple = (fields: Array<[string, string]>) =>
  "0c" + fields.length.toString(16).padStart(8, "0") + fields.map(([k, v]) => k.length.toString(16).padStart(2, "0") + asciiHex(k) + v).join("");
/** What get-user-position returns for a wallet with a loan: (some {borrowed-amount, borrowed-block, collaterals, debt-shares}). */
const LOAN = "0x0a" + tuple([["borrowed-amount", "01" + hex16(5000000n)], ["borrowed-block", "01" + hex16(100n)], ["collaterals", "0b00000000"], ["debt-shares", "01" + hex16(4900000n)]]);
const NONE = "0x09";
const LP_HELD = okUint(2650500000n);
const LP_EMPTY = okUint(0n);
const RATES: Record<string, string> = {
  "get-lp-params": "0x0c00000002" + "0c" + asciiHex("total-assets") + "01" + hex16(10000000000n) + "0c" + asciiHex("total-shares") + "01" + hex16(9000000000n),
  "get-debt-params": "0x0c00000002" + "0d" + asciiHex("open-interest") + "01" + hex16(5000000000n) + "11" + asciiHex("total-debt-shares") + "01" + hex16(4800000000n),
  "get-ir-params": "0x0c00000004" + "07" + asciiHex("base-ir") + "01" + hex16(10000000000n) + "0a" + asciiHex("ir-slope-1") + "01" + hex16(100000000000n)
    + "0a" + asciiHex("ir-slope-2") + "01" + hex16(1000000000000n) + "10" + asciiHex("utilization-kink") + "01" + hex16(800000000000n),
};

/** One way a read comes back: an HTTP status other than 200 (the scout's call throws), a dropped connection, or a body. */
type Shape = { name: string; status?: number; throws?: boolean; body?: unknown };
const BROKEN: Shape[] = [
  { name: "HTTP 500", status: 500 },
  { name: "HTTP 404", status: 404 },
  { name: "HTTP 403", status: 403 },
  { name: "connection dropped", throws: true },
  { name: "okay false", body: { okay: false, cause: "Runtime error" } },
  { name: "okay with no result", body: { okay: true } },
  { name: "empty result", body: { okay: true, result: "0x" } },
  { name: "result that is not Clarity", body: { okay: true, result: "0xzz" } },
  { name: "an err response", body: { okay: true, result: errUint(1n) } },
  { name: "a list of something else", body: { okay: true, result: "0x070b0000000103" } },
  { name: "an empty JSON body", body: {} },
  { name: "null body", body: null },
];

type Read = (contractId: string, fn: string, args?: string[]) => Promise<{ okay: boolean; result?: string }>;
/** A read that answers `fn` with `shape` and everything else from `good`. */
function readWith(good: Record<string, string>, fn: string | null, shape: Shape | null): Read {
  return async (_contract, f) => {
    if (shape && f === fn) {
      if (shape.throws) throw new Error("socket hang up");
      if (shape.status && shape.status !== 200) throw new Error(`HTTP ${shape.status}`);
      return shape.body as { okay: boolean; result?: string };
    }
    const r = good[f];
    return r === undefined ? { okay: true, result: "0x0700000000000000000000000000000000" } : { okay: true, result: r };
  };
}

const api = scout as unknown as Record<string, Function>;
const SAYS_NONE = /no (supply )?position|no supply|no aeusdc supply|nothing (supplied|held)/i;

describe("what a Granite holder is told", () => {
  test("a wallet holding Granite LP shares is told it has a Granite supply, never 'No supply position'", async () => {
    const { position } = await api.getGranitePosition(W, readWith({ ...RATES, "get-balance": LP_HELD, "get-user-position": NONE }, null, null));
    expect(position).toMatchObject({ has_position: true, state: "held" });
    expect(position.detail).toMatch(/2650\.5 LP shares/);
    expect(position.detail).not.toMatch(SAYS_NONE);
  });

  test("a wallet with a Granite loan is told it has one, never 'no position'", async () => {
    const { position } = await api.getGranitePosition(W, readWith({ ...RATES, "get-balance": LP_EMPTY, "get-user-position": LOAN }, null, null));
    expect(position).toMatchObject({ has_position: true, state: "held" });
    expect(position.detail).toMatch(/loan/i);
  });

  test("a wallet with neither is told it has no Granite position", async () => {
    const { position } = await api.getGranitePosition(W, readWith({ ...RATES, "get-balance": LP_EMPTY, "get-user-position": NONE }, null, null));
    expect(position).toMatchObject({ has_position: false, state: "none" });
  });

  test("when the Granite read fails, the scout says it could not read Granite, never 'no position'", async () => {
    const { position } = await api.getGranitePosition(W, readWith({ ...RATES, "get-user-position": NONE }, "get-balance", { name: "HTTP 500", status: 500 }));
    expect(position.state).toBe("unknown");
    expect(position.detail).toMatch(/could not read Granite/i);
    expect(position.detail).not.toMatch(SAYS_NONE);
  });

  test("the report rows say what was read: ACTIVE, UNKNOWN, or no position, and never 'no position' beside a supply", () => {
    expect(typeof api.graniteRows).toBe("function");
    const held = api.graniteRows({ has_position: true, state: "held", detail: "Active aeUSDC supply on Granite (1 LP shares)", lp_shares: "1000000", loan: false });
    expect(held.position).toMatch(/\*\*ACTIVE\*\*/);
    expect(held.liquidation).not.toMatch(SAYS_NONE);
    const unknown = api.graniteRows({ has_position: false, state: "unknown", detail: "Could not read Granite (x)" });
    expect(unknown.position).toMatch(/\*\*UNKNOWN\*\*/);
    expect(unknown.liquidation).toMatch(/not known/i);
    expect(unknown.liquidation).not.toMatch(SAYS_NONE);
    const loan = api.graniteRows({ has_position: true, state: "held", detail: "A Granite loan stands", lp_shares: "0", loan: true });
    expect(loan.liquidation).toMatch(/loan/i);
    const none = api.graniteRows({ has_position: false, state: "none", detail: "No supply or loan on Granite" });
    expect(none.position).toMatch(/No position/);
  });
});

/** Every position read in the scout, through every broken shape: always "could not read", never "none". */
describe("the class: every protocol's position reads, every status and body", () => {
  test("Granite: a broken supply or loan read is unknown, alone or beside a good one, and its rows never say none", async () => {
    const wrong: string[] = [];
    const GOOD_ANSWERS: Array<Record<string, string>> = [
      { "get-balance": LP_HELD, "get-user-position": NONE },
      { "get-balance": LP_EMPTY, "get-user-position": NONE },
      { "get-balance": LP_EMPTY, "get-user-position": LOAN },
    ];
    for (const fn of ["get-balance", "get-user-position"]) for (const shape of BROKEN) for (const good of GOOD_ANSWERS) {
      const { position } = await api.getGranitePosition(W, readWith({ ...RATES, ...good }, fn, shape));
      const rows = api.graniteRows ? api.graniteRows(position) : { position: "", liquidation: "" };
      const tag = `${fn} ${shape.name} beside ${JSON.stringify(good)}`;
      if (position.state !== "unknown") wrong.push(`${tag}: state ${position.state}`);
      if (position.has_position) wrong.push(`${tag}: called held`);
      if (SAYS_NONE.test(position.detail)) wrong.push(`${tag}: "${position.detail}"`);
      if (!/UNKNOWN/.test(rows.position) || SAYS_NONE.test(rows.liquidation)) wrong.push(`${tag}: rows ${JSON.stringify(rows)}`);
    }
    expect(wrong).toEqual([]);
  });

  test("Granite: the rate reads failing leave the position as read, and the rate out of the ranking", async () => {
    const wrong: string[] = [];
    for (const fn of ["get-lp-params", "get-debt-params", "get-ir-params"]) for (const shape of BROKEN) {
      const { position } = await api.getGranitePosition(W, readWith({ ...RATES, "get-balance": LP_HELD, "get-user-position": NONE }, fn, shape));
      if (position.state !== "held") wrong.push(`${fn} ${shape.name}: state ${position.state}`);
      if (position.supply_rate_read !== false) wrong.push(`${fn} ${shape.name}: rate called read`);
    }
    expect(wrong).toEqual([]);
  });

  test("Zest: a broken position read is unknown, never none", async () => {
    const wrong: string[] = [];
    for (const shape of BROKEN) {
      const p = await api.readZestPosition(W, readWith({}, "get-position", shape), {});
      if (p.state !== "unknown" || p.has_position) wrong.push(`get-position ${shape.name}: ${p.state} "${p.detail}"`);
      if (SAYS_NONE.test(p.detail)) wrong.push(`get-position ${shape.name}: "${p.detail}"`);
    }
    expect(wrong).toEqual([]);
  });

  test("HODLMM: a broken share, bin list or active bin read leaves that pool unread, never absent and never out of range", async () => {
    const wrong: string[] = [];
    const pools = (scout.HODLMM_POOLS as unknown[]).length;
    for (const shape of BROKEN) {
      const held = { "get-overall-balance": okUint(5000n), "get-user-bins": "0x070b00000001" + "01" + hex16(600n), "get-active-bin-id": "0x0700" + hex16(100n) };
      // A broken share read decides alone, even when the bin reads beside it answer.
      for (const good of [{}, held]) {
        const { positions } = await api.getHodlmmPositions(W, readWith(good, "get-overall-balance", shape));
        if (positions.unread.length !== pools || positions.pools.length !== 0) wrong.push(`get-overall-balance ${shape.name}: ${positions.unread.length} unread, ${positions.pools.length} read`);
      }
      // Shares are held, so the bins and the active bin decide the verdict: a broken one is unknown, not a range.
      for (const fn of ["get-user-bins", "get-active-bin-id"]) {
        const r = await api.getHodlmmPositions(W, readWith(held, fn, shape));
        if (r.positions.unread.length !== pools || r.positions.pools.length !== 0) wrong.push(`${fn} ${shape.name}: ${r.positions.unread.length} unread, ${r.positions.pools.length} read`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("when the Granite call cannot even be made, the scout says it could not read Granite, never 'no position'", async () => {
    const early: Read = (_c, f) => { if (f === "get-balance") throw new Error("no connection"); return readWith(RATES, null, null)(_c, f); };
    const { position } = await api.getGranitePosition(W, early);
    expect(position).toMatchObject({ has_position: false, state: "unknown" });
    expect(position.detail).not.toMatch(SAYS_NONE);
  });

  test("the best move never says 'No active positions' while a protocol could not be read, and names each one that was not", () => {
    const OPTION = [{ protocol: "HODLMM", pool: "STX-USDCx-10bps", apy_pct: 12, daily_usd: 1, monthly_usd: 30, gas_to_enter_stx: 0.02, note: "" }];
    const RANKING = { protocols: ["Zest", "Granite", "HODLMM"], out_of: 3, not_read: [] };
    const WALLET = { sbtc: { amount: 0, usd: 0, atomic: "0" }, stx: { amount: 0, usd: 0, atomic: "0" }, usdcx: { amount: 5, usd: 5, atomic: "5000000" },
      usdh: { amount: 0, usd: 0, atomic: "0" }, susdh: { amount: 0, usd: 0, atomic: "0" }, ststx: { amount: 0, usd: 0, atomic: "0" },
      aeusdc: { amount: 0, usd: 0, atomic: "0" }, zest: { amount: 0, usd: 0, atomic: "0" }, leo: { amount: 0, usd: 0, atomic: "0" } };
    const wrong: string[] = [];
    for (const zestOut of [false, true]) for (const graniteOut of [false, true]) for (const hodlmmOut of [false, true]) {
      const zest = { has_position: false, state: zestOut ? "unknown" : "none", detail: "", holdings: [], debt: [] };
      const granite = { has_position: false, state: graniteOut ? "unknown" : "none", detail: "" };
      const hodlmm = { has_position: false, pools: [], unread: hodlmmOut ? [{ pool_id: "dlmm_1", name: "sBTC-USDCx-10bps" }] : [] };
      const said = api.getBestMove(WALLET, zest, granite, hodlmm, OPTION, RANKING).recommendation as string;
      const tag = `zest ${zest.state}, granite ${granite.state}, hodlmm ${hodlmmOut ? "unread" : "read"}`;
      const allRead = !zestOut && !graniteOut && !hodlmmOut;
      if (!allRead && /No active positions\./.test(said)) wrong.push(`${tag}: "${said}"`);
      if (allRead && !/No active positions\./.test(said)) wrong.push(`${tag}: everything was read, yet "${said}"`);
      if (zestOut && !/Zest could not be checked/.test(said)) wrong.push(`${tag}: Zest not named in "${said}"`);
      if (graniteOut && !/Granite could not be checked/.test(said)) wrong.push(`${tag}: Granite not named in "${said}"`);
      if (hodlmmOut && !/could not be read, so any position there/.test(said)) wrong.push(`${tag}: HODLMM not named in "${said}"`);
      // Nothing is "found" on a protocol that was not read.
      if (graniteOut && /found on Granite/.test(said)) wrong.push(`${tag}: claims a Granite finding in "${said}"`);
      if (hodlmmOut && /found on (Granite or )?HODLMM/.test(said)) wrong.push(`${tag}: claims a HODLMM finding in "${said}"`);
    }
    expect(wrong).toEqual([]);
  });

  test("a Granite position that could not be read makes the run degraded", () => {
    const zest = { has_position: false, state: "none", detail: "" };
    const ranking = { protocols: ["Zest", "Granite", "HODLMM"], out_of: 3, not_read: [] };
    const hodlmm = { has_position: false, pools: [], unread: [] };
    expect(api.scoutStatus(10, zest, ranking, hodlmm, { has_position: false, state: "none", detail: "" })).toBe("ok");
    expect(api.scoutStatus(10, zest, ranking, hodlmm, { has_position: false, state: "unknown", detail: "" })).toBe("degraded");
  });

  test("the scan as a whole: a Granite read that fails makes the run degraded, and the best move never says 'No active positions'", async () => {
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.endsWith(`/address/${W}/balances`)) return Response.json({ stx: { balance: "0", locked: "0" }, fungible_tokens: {} });
        if (u.pathname.endsWith("/state-v1/get-balance")) return new Response("down", { status: 500 });
        if (u.pathname.endsWith("/state-v1/get-user-position")) return Response.json({ okay: true, result: NONE });
        if (u.pathname.includes("/call-read/")) return Response.json({ okay: true, result: "0x0700000000000000000000000000000000" });
        return Response.json({});
      },
    });
    try {
      const p = Bun.spawn(["bun", "run", SCOUT, "run", "--wallet", W], { env: { ...process.env, HIRO_API: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
      const j = JSON.parse(await new Response(p.stdout).text());
      await p.exited;
      expect(j.zbg_positions.granite.state).toBe("unknown");
      expect(j.status).toBe("degraded");
      expect(j.best_move.recommendation).not.toMatch(/No active positions\./);
      expect(j.best_move.recommendation).toMatch(/Granite could not be checked/);
      expect(j.rendered_report).toMatch(/\| Granite +\| \*\*UNKNOWN\*\* \|/);
      expect(j.rendered_report).not.toMatch(/Granite liquidation \| N\/A \(no position\)/);
    } finally {
      server.stop(true);
    }
  }, 90_000);
});
