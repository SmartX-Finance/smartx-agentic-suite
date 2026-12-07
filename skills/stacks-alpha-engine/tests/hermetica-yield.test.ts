/**
 * The Hermetica yield is the growth the rate earned, and the unstaking wait is the one Hermetica sets for this wallet.
 *
 * Run: bun test skills/stacks-alpha-engine/tests/hermetica-yield.test.ts
 *
 * Plain version: the engine annualised the USDh-per-sUSDh rate from 1.0 at the contract's deploy. The rate reads 1.0
 * there only through the contract's fallback for an empty reserve; once funded, minutes later, it read 1.18431876. So
 * the opening 18% was counted as yield, and a USDh holder was offered about 22.7% a year where the rate has earned
 * about 6.9%. When the rate could not be read it typed in 5%. And every Hermetica step said "7-day" cooldown without
 * reading it: Hermetica sets the wait per address, up to 30 days.
 *
 * Mainnet reads, 7 December 2026: `staking-v1-1.get-usdh-per-susdh` 1.28468334 now and 1.18431876 at stacks block
 * 3569757 (burn time 1758050378); `staking-state-v1.get-custom-cooldown` 604800 (7 days) for two wallets.
 */
import { describe, expect, test } from "bun:test";
import { buildWithdrawInstructions, hermeticaYieldOptions, scoutHermetica } from "../stacks-alpha-engine.ts";

const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
/** WALLET as a Clarity principal, encoded by hand from its c32 form (version 22, then the hash160). */
const WALLET_CV = "0x0516b1064d57883ff6838edac68884486fc34164bb1e";
const START = { rate: 1.18431876, at: 1758050378 };
const NOW = 1796601600; // 7 December 2026, 00:00 UTC
const RATE_NOW = 128468334n;
const DAY = 86400;

const uintHex = (n: bigint) => "0x01" + n.toString(16).padStart(32, "0");
const okUint = (n: bigint) => "0x0701" + n.toString(16).padStart(32, "0");

type Answer = bigint | "fail" | "throw";
function chain(rate: Answer, cooldown: Answer, calls: string[] = []) {
  return async (contract: string, fn: string, args: string[] = []) => {
    calls.push(`${contract.split(".")[1]}.${fn}(${args.join(",")})`);
    const a = fn === "get-usdh-per-susdh" ? rate : fn === "get-custom-cooldown" ? cooldown : "fail";
    if (a === "throw") throw new Error("HTTP 429");
    if (a === "fail") return { okay: false };
    // The rate comes back wrapped in (ok ...); the cooldown is a bare uint, as each contract returns it.
    return { okay: true, result: fn === "get-usdh-per-susdh" ? okUint(a) : uintHex(a) };
  };
}

function holding(usdh: number) {
  const bal = (amount: number, atomic = "0") => ({ amount, usd: amount, atomic });
  return {
    sbtc: bal(0), stx: bal(0), usdcx: bal(0), usdh: bal(usdh, String(usdh * 1e8)), susdh: bal(0),
    aeusdc: bal(0), ststx: bal(0), zest: bal(0), leo: bal(0),
  } as never;
}

async function optionsFor(rate: Answer, cooldown: Answer, now = NOW, usdh = 100) {
  const { position } = await scoutHermetica(WALLET, chain(rate, cooldown), now);
  return { position, options: hermeticaYieldOptions(holding(usdh), position) };
}

const grown = (rate: number, now: number) => Math.round((Math.pow(rate / START.rate, 365 / ((now - START.at) / DAY)) - 1) * 100 * 100) / 100;

describe("the Hermetica yield a person is offered", () => {
  test("a USDh holder is offered the growth since staking was funded, about 7% a year, not 22.7% counted from 1.0", async () => {
    const { options } = await optionsFor(RATE_NOW, 604800n);
    expect(options).toHaveLength(1);
    expect(options[0].apy_pct).toBe(grown(1.28468334, NOW));
    expect(options[0].apy_pct).toBeGreaterThan(6);
    expect(options[0].apy_pct).toBeLessThan(8);
  });

  test("a rate that could not be read is never shown as a typed 5% yield", async () => {
    for (const rate of ["fail", "throw"] as const) {
      const { options, position } = await optionsFor(rate, 604800n);
      expect(options, rate).toEqual([]);
      expect(position.apy_estimate_pct, rate).toBeNull();
      expect(position.exchange_rate, rate).toBeNull();
    }
  });

  test("a rate at or below where it started is not offered as a yield", async () => {
    for (const raw of [118431876n, 100000000n, 50000000n]) {
      const { options } = await optionsFor(raw, 604800n);
      expect(options, String(raw)).toEqual([]);
    }
  });
});

describe("the unstaking wait a person is told", () => {
  test("a wallet Hermetica gives 30 days is told 30 days, never 7", async () => {
    const { options, position } = await optionsFor(RATE_NOW, 2592000n);
    expect(position.cooldown_seconds).toBe(2592000);
    expect(options[0].note).toMatch(/waits 30 days for this wallet/);
    expect(options[0].note).not.toMatch(/7-day|7 day/);
  });

  test("the wait is read for the person's own address", async () => {
    const calls: string[] = [];
    await scoutHermetica(WALLET, chain(RATE_NOW, 604800n, calls), NOW);
    expect(calls).toContain(`staking-state-v1.get-custom-cooldown(${WALLET_CV})`);
  });

  test("a wait that could not be read says so, never 7 days", async () => {
    for (const cooldown of ["fail", "throw"] as const) {
      const { options, position } = await optionsFor(RATE_NOW, cooldown);
      expect(position.cooldown_seconds, cooldown).toBeNull();
      expect(options[0].note, cooldown).toMatch(/could not be read/);
      expect(options[0].note, cooldown).not.toMatch(/7-day|7 day/);
    }
  });

  test("a USDCx holder offered the swap first is told the same wait", async () => {
    const { position } = await scoutHermetica(WALLET, chain(RATE_NOW, 1209600n), NOW);
    const bal = (amount: number) => ({ amount, usd: amount, atomic: String(amount * 1e6) });
    const balances = { ...(holding(0) as object), usdh: { amount: 0, usd: 0, atomic: "0" }, usdcx: bal(50) } as never;
    const [opt] = hermeticaYieldOptions(balances, position);
    expect(opt.tier).toBe("swap_first");
    expect(opt.note).toMatch(/waits 14 days for this wallet/);
  });

  function withdrawFor(cooldown: number | null) {
    const scout = {
      wallet: WALLET,
      balances: { ...(holding(0) as object), susdh: { amount: 10, usd: 10, atomic: "1000000000" } },
      positions: { hermetica: { has_position: true, detail: "", susdh_balance: 10, exchange_rate: 1.28468334, apy_estimate_pct: 6.9, cooldown_seconds: cooldown, staking_enabled: true } },
    } as never;
    return buildWithdrawInstructions("hermetica", scout);
  }

  test("the withdraw states the wait this wallet will face before the claim", () => {
    const text = JSON.stringify(withdrawFor(2592000));
    expect(text).toMatch(/30 days/);
    expect(text).not.toMatch(/7-day|7 day/);
  });

  test("a withdraw whose wait could not be read says so, never 7 days", () => {
    const text = JSON.stringify(withdrawFor(null));
    expect(text).toMatch(/could not be read/);
    expect(text).not.toMatch(/7-day|7 day/);
  });
});

/**
 * The whole class, generated: rates, clocks and waits crossed. The oracle works out the yield from the recorded start
 * and the wording of the wait on its own; nothing here is read from the engine.
 */
describe("the class: every rate, clock and wait", () => {
  const RATES: Answer[] = ["fail", "throw", 0n, 50000000n, 100000000n, 118431876n, 118431877n, 120000000n, 128468334n, 200000000n];
  const CLOCKS = [START.at - DAY, START.at, START.at + DAY, START.at + 30 * DAY, NOW, START.at + 1000 * DAY];
  const WAITS: Answer[] = ["fail", "throw", 0n, 3600n, 5400n, 86400n, 604800n, 1209600n, 2592000n];

  function wantApy(rate: Answer, now: number): number | null {
    if (typeof rate !== "bigint" || rate <= 0n || now <= START.at) return null;
    return grown(Number(rate) / 1e8, now);
  }
  function wantWait(w: Answer): RegExp {
    if (typeof w !== "bigint") return /could not be read/;
    const s = Number(w);
    if (s === 0) return /no cooldown for this wallet/;
    if (s % DAY === 0) return new RegExp(`waits ${s / DAY} days? for this wallet`);
    return new RegExp(`waits ${Math.round(s / 360) / 10} hours? for this wallet`);
  }

  test("every combination gives the yield and the wait the rule says", async () => {
    const wrong: string[] = [];
    let cases = 0;
    for (const rate of RATES) for (const now of CLOCKS) for (const wait of WAITS) {
      cases++;
      const apy = wantApy(rate, now);
      const { options, position } = await optionsFor(rate, wait, now);
      const label = `rate ${String(rate)}, ${Math.round((now - START.at) / DAY)} days, wait ${String(wait)}`;
      if (position.apy_estimate_pct !== apy) wrong.push(`${label}: yield ${position.apy_estimate_pct}, wanted ${apy}`);
      const offered = apy !== null && apy > 0;
      if (options.length !== (offered ? 1 : 0)) { wrong.push(`${label}: ${options.length} options, wanted ${offered ? 1 : 0}`); continue; }
      if (!offered) continue;
      if (options[0].apy_pct !== apy) wrong.push(`${label}: offered ${options[0].apy_pct}%, wanted ${apy}%`);
      if (!wantWait(wait).test(options[0].note)) wrong.push(`${label}: note "${options[0].note}"`);
      if (wait !== 604800n && /7-day|7 day/.test(options[0].note)) wrong.push(`${label}: says 7 days`);
    }
    expect(cases).toBe(RATES.length * CLOCKS.length * WAITS.length);
    expect(wrong).toEqual([]);
  });
});
