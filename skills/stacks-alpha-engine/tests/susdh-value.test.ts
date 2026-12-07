/**
 * sUSDh is worth Hermetica's rate in USDh, read from chain, times USDh's checked price; without either it is not valued.
 *
 * Run: bun test skills/stacks-alpha-engine/tests/susdh-value.test.ts
 *
 * Plain version: the engine valued each sUSDh at 1 USDh. Each sUSDh is a claim on USDh at
 * `staking-v1-1.get-usdh-per-susdh`, 1.28468334 on 7 December 2026, so a stake was shown about 22% below what it
 * redeems for (10 sUSDh as $10, where it is 12.85 USDh). The rate is the same read the Hermetica yield uses. USDh
 * itself is valued at the price two live sources agree on (0.987576 on 7 December), never at $1.
 *
 * The scans drive the real CLI with Stacks reads sent to a local stub through HIRO_API. Bitflow and CoinGecko are the
 * real hosts, so a scan's dollar figure is checked against the USDh price that same scan used.
 */
import { describe, expect, test } from "bun:test";
import * as engine from "../stacks-alpha-engine.ts";

const ENGINE = new URL("../stacks-alpha-engine.ts", import.meta.url).pathname;
const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const SUSDH = "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG.susdh-token-v1::susdh";
const okUint = (n: bigint) => "0x0701" + n.toString(16).padStart(32, "0");
const uint = (n: bigint) => "0x01" + n.toString(16).padStart(32, "0");
const RATE = 1.28468334;
/** What a scan should show for this many sUSDh, from the USDh price that scan used: null when it had none. */
const valued = (amount: number, usdh: number | null) => usdh === null ? null : Math.round(amount * RATE * usdh * 100) / 100;

async function scan(susdhAtomic: string, rateReads: boolean): Promise<Record<string, any>> {
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith(`/address/${W}/balances`)) {
        return Response.json({ stx: { balance: "0", locked: "0" }, fungible_tokens: { [SUSDH]: { balance: susdhAtomic } } });
      }
      if (u.pathname.endsWith("/staking-v1-1/get-usdh-per-susdh")) {
        return rateReads ? Response.json({ okay: true, result: okUint(128468334n) }) : Response.json({ okay: false, cause: "stub" });
      }
      if (u.pathname.endsWith("/staking-state-v1/get-custom-cooldown")) return Response.json({ okay: true, result: uint(604800n) });
      // No Zest account and no Granite loan, so the run is degraded only by what each case leaves unread.
      if (u.pathname.endsWith("/v0-market-vault/get-position")) return Response.json({ okay: true, result: "0x0801" + 600006n.toString(16).padStart(32, "0") });
      if (u.pathname.endsWith("/state-v1/get-user-position")) return Response.json({ okay: true, result: "0x09" });
      if (u.pathname.includes("/call-read/")) return Response.json({ okay: true, result: "0x0700000000000000000000000000000000" });
      return Response.json({});
    },
  });
  try {
    const p = Bun.spawn(["bun", "run", ENGINE, "scan", "--wallet", W], { env: { ...process.env, HIRO_API: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return JSON.parse(out);
  } finally {
    server.stop(true);
  }
}

describe("a wallet holding sUSDh", () => {
  test("10 sUSDh is shown as 12.85 USDh at Hermetica's rate, at USDh's checked price, never $10", async () => {
    const j = await scan("1000000000", true);
    const usdh = j.scout.prices.usdh;
    const want = valued(10, usdh);
    expect(j.scout.balances.susdh).toMatchObject({ atomic: "1000000000", amount: 10, usd: want });
    expect(j.scout.available.price_susdh).toBe(true);
    if (want !== null) {
      expect(j.rendered_report).toContain(`| sUSDh   | ${"10".padEnd(18)} | $${want} |`);
      expect(j.rendered_report).toContain(`| **Wallet Total** |              | **$${want}** |`);
    } else {
      // No USDh price this run: the stake is named as not valued, with the reason.
      expect(j.scout.available.unpriced.join(" ")).toMatch(/sUSDh: valued in USDh, which has no checked price/);
      expect(j.rendered_report).toMatch(/\| sUSDh +\| 10 +\| no checked price \|/);
    }
    expect(j.rendered_report).not.toMatch(/\| sUSDh +\| 10 +\| \$10 \|/);
  }, 60_000);

  test("when the rate cannot be read, sUSDh is not valued: never $10, and no total claims precision", async () => {
    const j = await scan("1000000000", false);
    expect(j.scout.balances.susdh.amount).toBe(10);
    // Handed on as unknown, never as $0, and the run says it is partial.
    expect(j.scout.balances.susdh.usd).toBeNull();
    expect(j.scout.status).toBe("degraded");
    expect(j.scout.available.price_susdh).toBe(false);
    expect(j.scout.available.unavailable.join(" ")).toMatch(/sUSDh could not be valued/);
    // A stake is never idle, so the idle figure needs no rate: nothing here is idle.
    expect(j.scout.best_move.idle_capital_usd).toBe(0);
    expect(j.scout.best_move.recommendation).toMatch(/sUSDh could not be valued/);
    expect(j.rendered_report).toMatch(/\| sUSDh +\| 10 +\| unknown \|/);
    expect(j.rendered_report).toMatch(/\| \*\*Wallet Total\*\* \|\s+\| \*\*unknown\*\* \|/);
    expect(j.rendered_report).not.toMatch(/\| sUSDh +\| 10 +\| \$10 \|/);
  }, 60_000);

  test("a stake of 1,000,000 sUSDh is valued at the rate's full eight places, never a rounded rate 34 cents short", async () => {
    const j = await scan("100000000000000", true);
    expect(j.scout.balances.susdh.usd).toBe(valued(1_000_000, j.scout.prices.usdh));
  }, 60_000);

  test("a wallet with no sUSDh is not marked incomplete when the rate cannot be read", async () => {
    const j = await scan("0", false);
    expect(j.scout.balances.susdh.usd).toBe(0);
    expect(j.scout.status).toBe("ok");
    expect(j.scout.available.unavailable.join(" ")).not.toMatch(/sUSDh/);
    expect(j.rendered_report).toMatch(/\| sUSDh +\| 0 +\| \$0 \|/);
  }, 60_000);
});

/** The value over many amounts and rates, against amount times rate worked out here. */
describe("the class: every amount and rate", () => {
  test("sUSDh is valued at amount times the rate times USDh's price to the cent, nothing without either, and zero is zero", () => {
    const susdhUsd = (engine as unknown as Record<string, (atomic: string, rate: number | null, usdh: number | null) => number | null>).susdhUsd;
    expect(typeof susdhUsd).toBe("function");
    const ATOMICS = ["0", "1", "99", "100000000", "123456789", "1000000000000", "5000000000000000"];
    const RATES: Array<number | null> = [null, 0, -1, Number.NaN, 1, 1.18431876, 1.28468334, 2.5];
    const USDH: Array<number | null> = [null, 0, -1, Number.NaN, 0.987576, 1];
    const wrong: string[] = [];
    for (const atomic of ATOMICS) for (const rate of RATES) for (const usdh of USDH) {
      const tag = `${atomic} at ${rate}, USDh ${usdh}`;
      const got = susdhUsd(atomic, rate, usdh);
      const amount = Number(atomic) / 1e8;
      if (atomic === "0") { if (got !== 0) wrong.push(`${tag}: ${got}, wanted 0`); continue; }
      if (rate === null || !(rate > 0) || usdh === null || !(usdh > 0)) { if (got !== null) wrong.push(`${tag}: ${got}, wanted not valued`); continue; }
      const exact = amount * rate * usdh;
      if (got === null || Math.abs(got - exact) > 0.005 + exact * 1e-12 || Math.round(got * 100) / 100 !== got) {
        wrong.push(`${tag}: ${got}, wanted ${exact} to the cent`);
      }
      if (rate * usdh !== 1 && amount >= 1 && got === Math.round(amount * 100) / 100) wrong.push(`${tag}: valued at one dollar each`);
    }
    expect(wrong).toEqual([]);
  });
});
