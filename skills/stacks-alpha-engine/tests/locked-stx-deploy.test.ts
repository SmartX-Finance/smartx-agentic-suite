/**
 * A deposit is sized only from coins that can move: STX locked in stacking is never deposited.
 *
 * Run: bun test skills/stacks-alpha-engine/tests/locked-stx-deploy.test.ts
 *
 * Plain version: Hiro's STX balance includes STX locked in stacking. The deploy checks read that total, so a stacker
 * holding about 268,600 STX with all but a few of them locked could ask to deposit 100 STX: the check passed, the
 * transaction was built, and it would fail on chain because only those few STX can move. The person pays the fee for nothing. Every deploy
 * check now reads the same free balance the idle figure is counted from.
 */
import { describe, expect, test } from "bun:test";
import * as engineModule from "../stacks-alpha-engine.ts";

const engine = engineModule as unknown as Record<string, Function>;
const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const STX_POOL = "dlmm_3"; // STX-USDCx-10bps
// A stacker shaped like the one read that day, in round figures: 4.5 STX free.
const TOTAL = 268604500000n;
const LOCKED = 268600000000n;

/** A scan as the engine writes it: the STX row carries the full balance and how much of it is locked. */
const rawScan = (total: bigint, locked: bigint, usdcx = 0n) => ({
  wallet: W,
  available: { balances: true, price_sbtc: true, price_stx: true, unavailable: [] },
  balances: {
    sbtc: { amount: 0, usd: 0, atomic: "0" },
    stx: { amount: Number(total) / 1e6, usd: 0, atomic: total.toString(), locked: Number(locked) / 1e6, locked_atomic: locked.toString() },
    usdcx: { amount: Number(usdcx) / 1e6, usd: 0, atomic: usdcx.toString() },
  },
  prices: { sbtc: 47379, stx: 0.208, usdcx: 1, usdh: 1, aeusdc: 1 },
  positions: {},
});
const scanOf = (total: bigint, locked: bigint, usdcx = 0n) => rawScan(total, locked, usdcx) as never;

const hasAddLiq = (b: { instructions: Array<{ tool: string; params?: Record<string, unknown> }> }) =>
  b.instructions.some(i => i.tool === "call_contract" && i.params?.functionName === "add-relative-liquidity-same-multi");

describe("a stacker's deposit", () => {
  test("a stacker asking to deposit 100 STX with only 4.5 STX free is refused before anything is built, and told the rest is locked", () => {
    const b = engine.buildDeployInstructions("hodlmm", 100_000_000, "stx", scanOf(TOTAL, LOCKED), STX_POOL, null, true);
    expect(hasAddLiq(b)).toBe(false);
    expect(b.refusal).toMatch(/you hold 4\.5 STX/);
    expect(b.refusal).toMatch(/locked in stacking/);
  });

  test("the same stacker can still deposit what is free", () => {
    const b = engine.buildDeployInstructions("hodlmm", 3_000_000, "stx", scanOf(TOTAL, LOCKED), STX_POOL, null, true);
    expect(b.refusal).toBeNull();
    expect(hasAddLiq(b)).toBe(true);
  });

  test("the wallet check every deploy passes first refuses locked STX too, by name", () => {
    expect(typeof engine.walletBalanceRefusal).toBe("function");
    const refusal = engine.walletBalanceRefusal(scanOf(TOTAL, LOCKED), "stx", 100_000_000);
    expect(refusal).toMatch(/you hold 4\.5 STX/);
    expect(refusal).toMatch(/locked in stacking/);
    expect(engine.walletBalanceRefusal(scanOf(TOTAL, LOCKED), "stx", 3_000_000)).toBeNull();
  });

  test("a counter amount of STX on a two sided deposit is held to the free STX as well", () => {
    // USDCx named, STX as the counter side.
    const b = engine.buildDeployInstructions("hodlmm", 1_000_000, "usdcx", scanOf(TOTAL, LOCKED, 5_000_000n), STX_POOL, 100_000_000, true);
    expect(hasAddLiq(b)).toBe(false);
    expect(b.refusal).toMatch(/4\.5 STX/);
  });
});

describe("the class: every total, locked amount and request", () => {
  test("a deposit is built exactly when the request fits in what is free, by both checks, and the free figure is the idle function's", () => {
    expect(typeof engine.walletBalanceRefusal).toBe("function");
    expect(typeof engine.movableBalances).toBe("function");
    const TOTALS = [0n, 5_000_000n, 4_500_000n, TOTAL];
    const LOCKS = [0n, 1n, 3_000_000n, LOCKED, TOTAL, TOTAL + 5n];
    const ASKS = [1_000_000, 2_000_000, 3_000_000, 4_000_000, 4_500_000, 100_000_000];
    const wrong: string[] = [];
    let cases = 0;
    for (const total of TOTALS) for (const locked of LOCKS) for (const ask of ASKS) {
      cases++;
      const scan = scanOf(total, locked);
      const lockedHeld = locked > total ? total : locked;
      const free = total - lockedHeld;
      const fits = BigInt(ask) <= free;
      const tag = `total ${total} locked ${locked} ask ${ask}`;
      const b = engine.buildDeployInstructions("hodlmm", ask, "stx", scan, STX_POOL, null, true);
      if (hasAddLiq(b) !== fits) wrong.push(`${tag}: builder ${hasAddLiq(b) ? "built" : `refused (${b.refusal})`}`);
      const r = engine.walletBalanceRefusal(scan, "stx", ask);
      if ((r === null) !== fits) wrong.push(`${tag}: wallet check ${r === null ? "passed" : `refused (${r})`}`);
      const movable = engine.movableBalances(scan);
      const idleView = engine.withoutLockedStx(rawScan(total, locked).balances, lockedHeld, 0.208);
      if (movable.stx.atomic !== free.toString() || movable.stx.atomic !== idleView.stx.atomic) wrong.push(`${tag}: movable ${movable.stx.atomic}, idle view ${idleView.stx.atomic}, free ${free}`);
      if (wrong.length > 20) break;
    }
    expect(cases).toBe(144);
    expect(wrong).toEqual([]);
  });
});

describe("the engine's own read and deploy command", () => {
  const BODY = { stx: { balance: TOTAL.toString(), locked: LOCKED.toString() }, fungible_tokens: {} };

  test("the scan's own balance read carries the locked amount, so its free STX is what the deploy checks read", () => {
    // No price is needed: the free STX is counted in its own units.
    const unpriced = { usd: { sbtc: null, stx: null, usdcx: null, usdh: null, ststx: null, zest: null, leo: null }, unread: {}, sources: [] };
    const read = engine.walletRead(BODY, unpriced);
    expect(read.balances.stx.locked_atomic).toBe(LOCKED.toString());
    const scan = { balances: read.balances, prices: read.prices };
    expect(engine.movableBalances(scan).stx.atomic).toBe((TOTAL - LOCKED).toString());
    expect(engine.walletBalanceRefusal(scan, "stx", 100_000_000)).toMatch(/locked in stacking/);
    expect(engine.walletBalanceRefusal(scan, "stx", 3_000_000)).toBeNull();
  });

  /** The deploy command against a stub for the Stacks reads (Bitflow and CoinGecko stay the real hosts). */
  async function deploy(protocol: string, amount: string) {
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.endsWith(`/address/${W}/balances`)) return Response.json(BODY);
        if (u.pathname.endsWith("/state-v1/get-user-position")) return Response.json({ okay: true, result: "0x09" });
        if (u.pathname.includes("/call-read/")) return Response.json({ okay: true, result: "0x0701" + "0".repeat(32) });
        return Response.json({});
      },
    });
    try {
      const engineFile = new URL("../stacks-alpha-engine.ts", import.meta.url).pathname;
      const p = Bun.spawn(["bun", "run", engineFile, "deploy", "--wallet", W, "--protocol", protocol, "--token", "stx", "--amount", amount],
        { env: { ...process.env, HIRO_API: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
      const out = await new Response(p.stdout).text();
      await p.exited;
      return JSON.parse(out);
    } finally {
      server.stop(true);
    }
  }

  test("a stacker's 100 STX Zest deposit is refused by the deploy command itself, named as locked, whatever the gates say", async () => {
    const j = await deploy("zest", "100000000");
    expect(j.status).toBe("refused");
    expect(j.refusal_reasons.join(" ")).toMatch(/you hold 4\.5 STX/);
    expect(j.refusal_reasons.join(" ")).toMatch(/locked in stacking/);
    expect(j.action?.details?.instructions ?? []).toEqual([]);
  }, 120_000);
});
