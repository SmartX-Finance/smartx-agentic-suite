/**
 * Idle capital is what sits unused in the wallet, never STX that is locked in stacking.
 *
 * Run: bun test skills/zbg-yield-scout/tests/idle-capital.test.ts
 *
 * Plain version: SmartX's console shows this scout's `best_move.idle_capital_usd` as the wallet's "idle" figure.
 * Hiro's `stx.balance` includes STX locked in stacking (a stacking wallet read on 7 December 2026 held about 268,600
 * STX, all but a few of them locked), and the scout added all of it up as idle, then told a fully stacked wallet
 * "No active positions. All $X is idle in wallet." Locked STX is already at work and cannot move until it unlocks.
 */
import { describe, expect, test } from "bun:test";
import * as scout from "../zbg-yield-scout.ts";

const SCOUT = new URL("../zbg-yield-scout.ts", import.meta.url).pathname;
const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const SBTC = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token::sbtc-token";
const USDCX = "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx::usdcx-token";

async function run(stx: { balance: string; locked: string }): Promise<Record<string, any>> {
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith(`/address/${W}/balances`)) return Response.json({ stx, fungible_tokens: {} });
      if (u.pathname.includes("/call-read/")) return Response.json({ okay: true, result: "0x0700000000000000000000000000000000" });
      return Response.json({});
    },
  });
  try {
    const p = Bun.spawn(["bun", "run", SCOUT, "run", "--wallet", W], { env: { ...process.env, HIRO_API: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return JSON.parse(out);
  } finally {
    server.stop(true);
  }
}

describe("the idle figure SmartX shows", () => {
  test("a wallet whose STX is all stacked is not told it has idle capital, nor that it has no active position", async () => {
    const j = await run({ balance: "268600000000", locked: "268600000000" });
    expect(j.what_you_have.stx).toMatchObject({ amount: 268600, locked: 268600 });
    expect(j.best_move.idle_capital_usd).toBe(0);
    expect(j.best_move.recommendation).not.toMatch(/is idle in wallet|No active positions/);
    expect(j.best_move.recommendation).toMatch(/stacking \(268600 STX locked\)/);
    // Nothing can move, so no option is sized from the locked STX.
    for (const o of j.smart_options) expect(o.daily_usd ?? 0, `${o.protocol} ${o.pool}`).toBe(0);
    expect(j.rendered_report).toMatch(/The STX above includes 268600 STX locked in stacking/);
  }, 90_000);
});

/** Checked prices with sBTC and STX as given and USDCx at $1, so the sums below are easy to work by hand. */
const prices = (sbtc: number | null, stx: number | null) => ({
  usd: { sbtc, stx, usdcx: 1, usdh: null, ststx: null, zest: null, leo: null },
  unread: {}, sources: [],
});

/** Many wallets, against a sum worked out here from what is free: locked STX never counts. */
describe("the class: STX total, STX locked, the other coins and missing prices", () => {
  test("idle is the free coins only, to the cent; a free coin with no price leaves no figure; stacking is named as a position", () => {
    const api = scout as unknown as Record<string, Function>;
    const NONE = {
      zest: { has_position: false, state: "none", detail: "", holdings: [], debt: [] },
      granite: { has_position: false, detail: "" },
      hodlmm: { has_position: false, pools: [], unread: [] },
    };
    const OPTION = [{ protocol: "HODLMM", pool: "STX-USDCx-10bps", apy_pct: 12, daily_usd: 1, monthly_usd: 30, gas_to_enter_stx: 0.02, note: "" }];
    const RANKING = { protocols: ["HODLMM"], out_of: 3, not_read: [] };
    const cents = (amount: number, price: number) => Math.round(amount * price * 100) / 100;
    const TOTAL = [0n, 1n, 4500000n, 268604500000n];
    const LOCKED = [0n, 1n, 4500000n, 268600000000n, 300000000000n];
    const wrong: string[] = [];
    let cases = 0;
    for (const total of TOTAL) for (const locked of LOCKED) for (const sats of [0n, 2511n]) for (const usdcx of [0n, 5000000n])
    for (const sbtcPrice of [null, 47379]) for (const stxPrice of [null, 0.208117]) {
      const hiro = { stx: { balance: total.toString(), locked: locked.toString() }, fungible_tokens: { [SBTC]: { balance: sats.toString() }, [USDCX]: { balance: usdcx.toString() } } };
      const read = api.walletFrom(hiro, prices(sbtcPrice, stxPrice));
      const move = api.getBestMove(read.balances, NONE.zest, NONE.granite, NONE.hodlmm, OPTION, RANKING, read.free);
      cases++;
      const lockedHeld = locked > total ? total : locked;
      const freeStx = Number(total - lockedHeld) / 1e6;
      const parts: Array<number | null> = [
        sats === 0n ? 0 : sbtcPrice === null ? null : cents(Number(sats) / 1e8, sbtcPrice),
        freeStx === 0 ? 0 : stxPrice === null ? null : cents(freeStx, stxPrice),
        cents(Number(usdcx) / 1e6, 1),
      ];
      const want = parts.some((v) => v === null) ? null : Math.round((parts as number[]).reduce((a, v) => a + v, 0) * 100) / 100;
      const tag = `total ${total} locked ${locked} sats ${sats} usdcx ${usdcx} prices ${sbtcPrice}/${stxPrice}`;
      if (move.idle_capital_usd !== want) wrong.push(`${tag}: idle ${move.idle_capital_usd}, wanted ${want}`);
      if (read.balances.stx.amount !== Number(total) / 1e6) wrong.push(`${tag}: what you have shows ${read.balances.stx.amount} STX, wanted all ${Number(total) / 1e6}`);
      if (read.balances.stx.locked !== Number(lockedHeld) / 1e6) wrong.push(`${tag}: locked ${read.balances.stx.locked}, wanted ${Number(lockedHeld) / 1e6}`);
      if (lockedHeld > 0n && (/No active positions|is idle in wallet/.test(move.recommendation) || !/stacking \(/.test(move.recommendation))) {
        wrong.push(`${tag}: a stacking wallet was told "${move.recommendation}"`);
      }
      if (wrong.length > 20) break;
    }
    expect(cases).toBe(320);
    expect(wrong).toEqual([]);
  });
});
