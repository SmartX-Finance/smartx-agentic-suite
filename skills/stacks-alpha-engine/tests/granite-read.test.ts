/**
 * The engine sees a Granite supply where it is held, and a Granite read that failed is never "no supply".
 *
 * Run: bun test skills/stacks-alpha-engine/tests/granite-read.test.ts
 *
 * Plain version: the engine looked for a Granite supply inside `state-v1.get-user-position`, which holds LOANS
 * (borrowed amount, collateral, debt shares) and never supply shares. So every Granite supplier was told "No aeUSDC
 * supply on Granite LP", its share count stayed 0, and a withdraw from Granite said there was nothing to withdraw. A
 * read that failed said "Granite read failed" beside the same "Idle" row. A supply is the LP token, read with
 * `get-balance`, exactly as zbg-yield-scout reads it; this file also runs both skills on the same answers and checks
 * they agree.
 */
import { describe, expect, test } from "bun:test";
import * as engineModule from "../stacks-alpha-engine.ts";
import * as scoutModule from "../../zbg-yield-scout/zbg-yield-scout.ts";

const engine = engineModule as unknown as Record<string, Function>;
const scout = scoutModule as unknown as Record<string, Function>;

const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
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

/** One way a read comes back: an HTTP status other than 200 (the call throws), a dropped connection, or a body. */
type Shape = { name: string; status?: number; throws?: boolean; body?: unknown };
const BROKEN: Shape[] = [
  { name: "HTTP 500", status: 500 },
  { name: "HTTP 404", status: 404 },
  { name: "HTTP 429", status: 429 },
  { name: "connection dropped", throws: true },
  { name: "okay false", body: { okay: false, cause: "Runtime error" } },
  { name: "okay with no result", body: { okay: true } },
  { name: "empty result", body: { okay: true, result: "0x" } },
  { name: "result that is not Clarity", body: { okay: true, result: "0xzz" } },
  { name: "an err response", body: { okay: true, result: errUint(1n) } },
  { name: "a list of something else", body: { okay: true, result: "0x070b0000000103" } },
  { name: "an account in another shape (no debt-shares)", body: { okay: true, result: "0x0a" + tuple([["borrowed-amount", "01" + hex16(5000000n)]]) } },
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

const SAYS_NONE = /no (aeusdc )?supply|no position|nothing to withdraw|no granite lp position/i;
const GOOD_ANSWERS: Array<Record<string, string>> = [
  { "get-balance": LP_HELD, "get-user-position": NONE },
  { "get-balance": LP_EMPTY, "get-user-position": NONE },
  { "get-balance": LP_EMPTY, "get-user-position": LOAN },
  { "get-balance": LP_HELD, "get-user-position": LOAN },
];

/** The least a withdraw, an exit or a status needs around a Granite position. */
const scanWith = (granite: unknown) => ({
  wallet: W,
  available: { balances: true, price_sbtc: true, price_stx: true, unavailable: [] },
  balances: { susdh: { amount: 0, usd: 0, atomic: "0" } },
  prices: { sbtc: 47379, stx: 0.208 },
  positions: {
    zest: { has_position: false, state: "none", detail: "", holdings: [], debt: [] },
    hermetica: { has_position: false, detail: "", susdh_balance: 0, exchange_rate: 1.28, apy_estimate_pct: 7, cooldown_seconds: 604800, staking_enabled: true },
    granite,
    hodlmm: { has_position: false, pools: [], unread: [] },
  },
  options: [],
}) as never;

describe("what a Granite supplier is told by the engine", () => {
  test("a wallet holding Granite LP shares is told it has a Granite supply, never 'No aeUSDC supply on Granite LP'", async () => {
    const { position } = await engine.scoutGranite(W, readWith({ ...RATES, "get-balance": LP_HELD, "get-user-position": NONE }, null, null));
    expect(position).toMatchObject({ has_position: true, state: "held", lp_shares: "2650500000", loan: false });
    expect(position.detail).toMatch(/2650\.5 LP shares/);
    expect(position.detail).not.toMatch(SAYS_NONE);
  });

  test("a wallet with a Granite loan is told it has one, never 'no supply'", async () => {
    const { position } = await engine.scoutGranite(W, readWith({ ...RATES, "get-balance": LP_EMPTY, "get-user-position": LOAN }, null, null));
    expect(position).toMatchObject({ has_position: true, state: "held", loan: true });
    expect(position.detail).toMatch(/borrowing account/);
  });

  test("a wallet with neither is told it has no Granite position", async () => {
    const { position } = await engine.scoutGranite(W, readWith({ ...RATES, "get-balance": LP_EMPTY, "get-user-position": NONE }, null, null));
    expect(position).toMatchObject({ has_position: false, state: "none", loan: false });
    expect(position.detail).toMatch(/No supply or loan on Granite/);
  });

  test("a supplier's withdraw redeems the shares the wallet holds, not 'nothing to withdraw'", async () => {
    const { position } = await engine.scoutGranite(W, readWith({ ...RATES, "get-balance": LP_HELD, "get-user-position": NONE }, null, null));
    const leg = engine.withdrawLegOrRefusal("granite", scanWith(position));
    expect(leg.refusal).toBeNull();
    const redeem = leg.instructions.find((i: { params?: { functionName?: string } }) => i.params?.functionName === "redeem");
    expect(redeem.params.functionArgs[0]).toEqual({ type: "uint", value: "2650500000" });
  });

  test("when Granite could not be read, a withdraw is refused as unread, never 'no Granite LP position', and an exit says Granite is missing", async () => {
    const { position } = await engine.scoutGranite(W, readWith(RATES, "get-balance", { name: "HTTP 500", status: 500 }));
    const leg = engine.withdrawLegOrRefusal("granite", scanWith(position));
    expect(leg.instructions).toBeNull();
    expect(leg.refusal.join(" ")).toMatch(/could not be read/);
    expect(leg.refusal.join(" ")).not.toMatch(SAYS_NONE);
    expect(engine.emergencyIncompleteNotes(scanWith(position))).toMatch(/INCOMPLETE: Granite could not be read/);
  });

  test("an exit for a wallet with a Granite loan says the loan is not repaid by it", async () => {
    const { position } = await engine.scoutGranite(W, readWith({ ...RATES, "get-balance": LP_EMPTY, "get-user-position": LOAN }, null, null));
    expect(engine.emergencyIncompleteNotes(scanWith(position))).toMatch(/Granite borrowing account/);
  });

  test("the report's Granite row says UNKNOWN when it could not be read, ACTIVE when held, and Idle only when read empty", async () => {
    expect(typeof engine.graniteRow).toBe("function");
    const unread = (await engine.scoutGranite(W, readWith(RATES, "get-user-position", { name: "okay false", body: { okay: false } }))).position;
    const held = (await engine.scoutGranite(W, readWith({ ...RATES, "get-balance": LP_HELD, "get-user-position": NONE }, null, null))).position;
    const none = (await engine.scoutGranite(W, readWith({ ...RATES, "get-balance": LP_EMPTY, "get-user-position": NONE }, null, null))).position;
    expect(engine.graniteRow(unread)).toMatch(/\| Granite +\| \*\*UNKNOWN\*\* \|/);
    expect(engine.graniteRow(held)).toMatch(/\| Granite +\| \*\*ACTIVE\*\* \|/);
    expect(engine.graniteRow(none)).toMatch(/\| Granite +\| Idle \|/);
  });

  test("a Granite position that could not be read makes the engine's run degraded", () => {
    const base = { balancesAvailable: true, priceSbtcAvailable: true, priceStxAvailable: true, zest: { has_position: false, state: "none", detail: "", supply_apy_pct: 3 }, sourceCount: 10, hodlmm: { has_position: false, pools: [], unread: [] } };
    expect(engine.scanStatus({ ...base, granite: { has_position: false, state: "none", detail: "", accepted_token: "aeUSDC" } })).toBe("ok");
    expect(engine.scanStatus({ ...base, granite: { has_position: false, state: "unknown", detail: "", accepted_token: "aeUSDC" } })).toBe("degraded");
  });
});

describe("the class: every way a Granite read can come back", () => {
  test("a broken supply or loan read is unknown, alone or beside a good one, never 'none', and its row and withdraw never say none", async () => {
    const wrong: string[] = [];
    for (const fn of ["get-balance", "get-user-position"]) for (const shape of BROKEN) for (const good of GOOD_ANSWERS) {
      const { position } = await engine.scoutGranite(W, readWith({ ...RATES, ...good }, fn, shape));
      const tag = `${fn} ${shape.name} beside ${JSON.stringify(good)}`;
      if (position.state !== "unknown") wrong.push(`${tag}: state ${position.state}`);
      if (position.has_position) wrong.push(`${tag}: called held`);
      if (SAYS_NONE.test(position.detail)) wrong.push(`${tag}: "${position.detail}"`);
      if (!/UNKNOWN/.test(engine.graniteRow(position))) wrong.push(`${tag}: row ${engine.graniteRow(position)}`);
      const leg = engine.withdrawLegOrRefusal("granite", scanWith(position));
      if (leg.instructions !== null || SAYS_NONE.test(leg.refusal.join(" "))) wrong.push(`${tag}: withdraw ${JSON.stringify(leg.refusal)}`);
    }
    expect(wrong).toEqual([]);
  });

  test("the rate reads failing leave the position as read", async () => {
    const wrong: string[] = [];
    for (const fn of ["get-lp-params", "get-debt-params", "get-ir-params"]) for (const shape of BROKEN) {
      const { position } = await engine.scoutGranite(W, readWith({ ...RATES, "get-balance": LP_HELD, "get-user-position": NONE }, fn, shape));
      if (position.state !== "held" || position.lp_shares !== "2650500000") wrong.push(`${fn} ${shape.name}: state ${position.state}, shares ${position.lp_shares}`);
    }
    expect(wrong).toEqual([]);
  });

  test("a call that throws before it is sent is still 'could not read', never 'none'", async () => {
    const early: Read = (c, f) => { if (f === "get-balance") throw new Error("no connection"); return readWith(RATES, null, null)(c, f); };
    const { position } = await engine.scoutGranite(W, early);
    expect(position).toMatchObject({ has_position: false, state: "unknown" });
    expect(position.detail).not.toMatch(SAYS_NONE);
  });
});

describe("the engine and the scout read one Granite account the same way", () => {
  test("on every answer, good or broken, both skills give the same state, shares and loan", async () => {
    const wrong: string[] = [];
    const cases: Array<[string, Read]> = [];
    for (const good of GOOD_ANSWERS) cases.push([`good ${JSON.stringify(good)}`, readWith({ ...RATES, ...good }, null, null)]);
    for (const fn of ["get-balance", "get-user-position", "get-lp-params"]) for (const shape of BROKEN) for (const good of GOOD_ANSWERS) {
      cases.push([`${fn} ${shape.name} beside ${JSON.stringify(good)}`, readWith({ ...RATES, ...good }, fn, shape)]);
    }
    for (const [tag, read] of cases) {
      const e = (await engine.scoutGranite(W, read)).position;
      const s = (await scout.getGranitePosition(W, read)).position;
      const pick = (p: { state?: string; has_position: boolean; lp_shares?: string; loan?: boolean }) =>
        JSON.stringify({ state: p.state, has_position: p.has_position, lp_shares: p.lp_shares ?? null, loan: p.loan ?? null });
      if (pick(e) !== pick(s)) wrong.push(`${tag}: engine ${pick(e)}, scout ${pick(s)}`);
    }
    expect(cases.length).toBe(4 + 3 * BROKEN.length * GOOD_ANSWERS.length);
    expect(wrong).toEqual([]);
  });
});

describe("Granite's supply rate is said as read only when its three reads came back whole", () => {
  const GOOD_RATE_READS = { ...RATES, "get-balance": LP_HELD, "get-user-position": NONE };

  test("with every rate read clean, the rate is read", async () => {
    const { position } = await engine.scoutGranite(W, readWith(GOOD_RATE_READS, null, null));
    expect(position.supply_rate_read).toBe(true);
    expect(position.supply_apy_pct).toBeGreaterThan(0);
  });

  test("the class: any one rate read broken in any way leaves the rate unread, so it is named and no option is built on it", async () => {
    const wrong: string[] = [];
    for (const fn of ["get-lp-params", "get-debt-params", "get-ir-params"]) for (const shape of BROKEN) {
      const { position } = await engine.scoutGranite(W, readWith(GOOD_RATE_READS, fn, shape));
      if (position.supply_rate_read !== false) wrong.push(`${fn} ${shape.name}: rate said read (${position.supply_apy_pct}%)`);
      // The position itself is still read: a broken rate is never a broken supply.
      if (position.state !== "held") wrong.push(`${fn} ${shape.name}: the supply was lost (${position.state})`);
    }
    expect(wrong).toEqual([]);
  });
});
