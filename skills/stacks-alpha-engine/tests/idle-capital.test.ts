/**
 * Idle capital is what sits unused in the wallet, never a position that is already deployed and earning.
 *
 * Run: bun test skills/stacks-alpha-engine/tests/idle-capital.test.ts
 *
 * Plain version: `best_move.idle_capital_usd` added up every coin the wallet holds. Three of those coins are
 * positions: sUSDh is a Hermetica stake, stSTX is stacked STX in coin form (1 stSTX was 1.197 STX on Bitflow's
 * stSTX/STX pool on 7 December 2026), and Hiro's `stx.balance` includes STX locked in stacking (a stacking wallet
 * read that day held about 268,600 STX, nearly all of it locked). All three were called idle, and STX options were
 * sized from STX that cannot move until it unlocks.
 *
 * The scans drive the real CLI with Stacks reads sent to a local stub through HIRO_API. Bitflow and CoinGecko are the
 * real hosts, so a figure that depends on a price they return is checked against the price that same scan used.
 */
import { describe, expect, test } from "bun:test";
import * as engine from "../stacks-alpha-engine.ts";

const ENGINE = new URL("../stacks-alpha-engine.ts", import.meta.url).pathname;
const W = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const ZEST = "SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7";
const FT = {
  usdcx: "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx::usdcx-token",
  susdh: "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG.susdh-token-v1::susdh",
  ststx: "SP4SZE494VC2YC5JYG7AYFQ44F5Q4PYV7DVMDPBG.ststx-token::ststx",
  zestSbtcShares: `${ZEST}.v0-vault-sbtc::zft`,
};
const hex16 = (n: bigint) => n.toString(16).padStart(32, "0");
const uint = (n: bigint) => "0x01" + hex16(n);
const okUint = (n: bigint) => "0x0701" + hex16(n);
const errUint = (n: bigint) => "0x0801" + hex16(n);
const okInt = (n: bigint) => "0x0700" + hex16(n);
const okUintList = (xs: bigint[]) => "0x070b" + xs.length.toString(16).padStart(8, "0") + xs.map((x) => "01" + hex16(x)).join("");

/** One kind of deployed position, as the chain shows it to the engine. */
type Holding = { stx?: { balance: string; locked: string }; ft?: Record<string, string>; reads?: Record<string, string> };

/** Every position kind the engine reads. None of it is idle. */
const POSITIONS: Record<string, Holding> = {
  "USDh staked in Hermetica (10 sUSDh)": { ft: { [FT.susdh]: "1000000000" } },
  "STX locked in stacking (268,600 STX)": { stx: { balance: "268600000000", locked: "268600000000" } },
  "stSTX, stacked STX in coin form (2.5 stSTX)": { ft: { [FT.ststx]: "2500000" } },
  "sBTC supplied on Zest": {
    ft: { [FT.zestSbtcShares]: "100000" },
    reads: { "v0-market-vault/get-position": errUint(600006n), "v0-vault-sbtc/convert-to-assets": okUint(100000n) },
  },
  "bins in a HODLMM pool": {
    reads: {
      "dlmm-pool-sbtc-usdcx-v-1-bps-10/get-overall-balance": okUint(5000n),
      "dlmm-pool-sbtc-usdcx-v-1-bps-10/get-user-bins": okUintList([600n]),
      "dlmm-pool-sbtc-usdcx-v-1-bps-10/get-active-bin-id": okInt(100n),
    },
  },
};

const FIVE_USDCX: Holding = { ft: { [FT.usdcx]: "5000000" } };
/** 5 USDCx at the price that scan checked (two live sources must agree), or null when it had none: never a $1 peg. */
const fiveUsdcx = (j: Record<string, any>): number | null =>
  j.scout.prices.usdcx === null ? null : Math.round(5 * j.scout.prices.usdcx * 100) / 100;

function merge(...hs: Holding[]): Holding {
  const out: Holding = { ft: {}, reads: {} };
  for (const h of hs) {
    if (h.stx) out.stx = h.stx;
    Object.assign(out.ft!, h.ft ?? {});
    Object.assign(out.reads!, h.reads ?? {});
  }
  return out;
}

const scans = new Map<string, Promise<Record<string, any>>>();
/** One scan per holding, shared by every test that asks for it. */
function scan(h: Holding): Promise<Record<string, any>> {
  const key = JSON.stringify(h);
  if (!scans.has(key)) scans.set(key, runScan(h));
  return scans.get(key)!;
}

async function runScan(h: Holding): Promise<Record<string, any>> {
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith(`/address/${W}/balances`)) {
        return Response.json({ stx: h.stx ?? { balance: "0", locked: "0" }, fungible_tokens: Object.fromEntries(Object.entries(h.ft ?? {}).map(([k, v]) => [k, { balance: v }])) });
      }
      if (u.pathname.includes("/call-read/")) {
        const [name, fn] = u.pathname.split("/").slice(-2);
        const hit = h.reads?.[`${name}/${fn}`];
        if (hit) return Response.json({ okay: true, result: hit });
        if (fn === "get-usdh-per-susdh") return Response.json({ okay: true, result: okUint(128468334n) });
        if (fn === "get-custom-cooldown") return Response.json({ okay: true, result: uint(604800n) });
        return Response.json({ okay: true, result: "0x0700000000000000000000000000000000" });
      }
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

describe("what the engine calls idle", () => {
  test("a wallet whose USDh is all staked in Hermetica is not told it has idle capital", async () => {
    const j = await scan(POSITIONS["USDh staked in Hermetica (10 sUSDh)"]!);
    // 10 sUSDh at Hermetica's rate, at the USDh price this scan checked, or not valued if it had none.
    const usdh = j.scout.prices.usdh;
    expect(j.scout.balances.susdh.usd).toBe(usdh === null ? null : Math.round(10 * 1.28468334 * usdh * 100) / 100);
    expect(j.scout.best_move.idle_capital_usd).toBe(0);
  }, 60_000);

  test("a wallet whose STX is all stacked is not told it has idle capital, nor a daily sum it is missing", async () => {
    const j = await scan(POSITIONS["STX locked in stacking (268,600 STX)"]!);
    expect(j.scout.balances.stx).toMatchObject({ amount: 268600, locked: 268600 });
    expect(j.scout.best_move.idle_capital_usd).toBe(0);
    expect(j.scout.best_move.opportunity_cost_daily_usd).toBe(0);
    for (const o of j.scout.options) expect(o.daily_usd, `${o.protocol} ${o.pool}`).toBe(0);
  }, 60_000);

  test("the report says how much STX is locked in stacking and that it is not idle", async () => {
    const j = await scan(POSITIONS["STX locked in stacking (268,600 STX)"]!);
    expect(j.rendered_report).toMatch(/The STX above includes 268600 STX locked in stacking/);
    expect(j.rendered_report).toMatch(/not counted as idle/);
  }, 60_000);

  test("an stSTX holder is not told the stSTX is idle, whether or not it has a price", async () => {
    const j = await scan(POSITIONS["stSTX, stacked STX in coin form (2.5 stSTX)"]!);
    expect(j.scout.best_move.idle_capital_usd).toBe(0);
  }, 60_000);

  test("sUSDh with no rate read leaves the idle figure standing: nothing staked is idle anyway", async () => {
    const j = await scan(merge(FIVE_USDCX, { ft: { [FT.susdh]: "1000000000" }, reads: { "staking-v1-1/get-usdh-per-susdh": errUint(1n) } }));
    expect(j.scout.available.price_susdh).toBe(false);
    expect(j.scout.best_move.idle_capital_usd).toBe(fiveUsdcx(j));
    expect(j.scout.best_move.recommendation).toMatch(/sUSDh could not be valued/);
  }, 60_000);
});

/** Every position kind alone, then beside 5 USDCx sitting free: only the 5 USDCx is ever idle. */
describe("the class: every position kind the engine reads", () => {
  test("no position is counted as idle, alone or beside a free coin", async () => {
    const wrong: string[] = [];
    for (const [kind, h] of Object.entries(POSITIONS)) {
      const alone = await scan(h);
      if (alone.scout.best_move.idle_capital_usd !== 0) wrong.push(`${kind}: idle ${alone.scout.best_move.idle_capital_usd}, wanted 0`);
      const beside = await scan(merge(h, FIVE_USDCX));
      if (beside.scout.best_move.idle_capital_usd !== fiveUsdcx(beside)) wrong.push(`${kind} beside 5 USDCx: idle ${beside.scout.best_move.idle_capital_usd}, wanted ${fiveUsdcx(beside)}`);
    }
    expect(wrong).toEqual([]);
  }, 400_000);

  test("the stub really shows each position: the scan sees it", async () => {
    const seen = async (k: string) => (await scan(POSITIONS[k]!)).scout;
    expect((await seen("USDh staked in Hermetica (10 sUSDh)")).positions.hermetica.has_position).toBe(true);
    expect((await seen("sBTC supplied on Zest")).positions.zest.has_position).toBe(true);
    expect((await seen("bins in a HODLMM pool")).positions.hodlmm.has_position).toBe(true);
    expect((await seen("STX locked in stacking (268,600 STX)")).balances.stx.locked).toBe(268600);
    expect((await seen("stSTX, stacked STX in coin form (2.5 stSTX)")).balances.ststx.amount).toBe(2.5);
  }, 400_000);
});

type Bal = { amount: number; usd: number; atomic: string; locked?: number };
type Wallet = Record<"sbtc" | "stx" | "usdcx" | "usdh" | "susdh" | "aeusdc" | "ststx" | "zest" | "leo", Bal>;

/** The idle sum over many wallets, against a sum worked out here from what is free and what is a position. */
describe("the class: every coin, locked STX and missing prices", () => {
  const DECIMALS: Record<keyof Wallet, number> = { sbtc: 8, stx: 6, usdcx: 6, usdh: 8, susdh: 8, aeusdc: 6, ststx: 6, zest: 6, leo: 6 };
  const PRICE: Record<keyof Wallet, number> = { sbtc: 47379, stx: 0.208117, usdcx: 1, usdh: 1, susdh: 1.28468334, aeusdc: 1, ststx: 0.249, zest: 0.128, leo: 0.0001 };
  const FREE = new Set(["sbtc", "stx", "usdcx", "usdh", "aeusdc", "zest", "leo"]);
  const bal = (k: keyof Wallet, atomic: bigint): Bal => {
    const amount = Number(atomic) / 10 ** DECIMALS[k];
    return { amount, usd: Math.round(amount * PRICE[k] * 100) / 100, atomic: atomic.toString() };
  };

  test("only coins free in the wallet are summed; locked STX, sUSDh and stSTX never are; a free coin with no price leaves no figure", () => {
    const api = engine as unknown as Record<string, Function>;
    expect(typeof api.withoutLockedStx).toBe("function");
    expect(typeof api.idleCapitalUsd).toBe("function");
    const AMOUNTS = [0n, 1n, 123456789n, 5000000000n];
    const LOCKED = [0n, 1n, 2500000000n, 5000000000n, 9000000000n];
    const keys = Object.keys(DECIMALS) as Array<keyof Wallet>;
    const wrong: string[] = [];
    let cases = 0;
    for (let mask = 0; mask < 1 << keys.length; mask++) {
      for (const a of AMOUNTS) for (const locked of LOCKED) for (const missing of [null, ...keys]) {
        const w = Object.fromEntries(keys.map((k) => [k, bal(k, mask & (1 << keys.indexOf(k)) ? a : 0n)])) as Wallet;
        const priced = Object.fromEntries(keys.map((k) => [k, k !== missing])) as Record<keyof Wallet, boolean>;
        const free = api.withoutLockedStx(w, locked, PRICE.stx) as Wallet;
        const got = api.idleCapitalUsd(free, priced) as number | null;
        cases++;
        const stxFree = BigInt(w.stx.atomic) > locked ? BigInt(w.stx.atomic) - locked : 0n;
        if (free.stx.atomic !== stxFree.toString()) wrong.push(`stx ${w.stx.atomic} locked ${locked}: free ${free.stx.atomic}, wanted ${stxFree}`);
        const parts = keys.filter((k) => FREE.has(k)).map((k) => (k === "stx" ? bal("stx", stxFree) : w[k]));
        const unpricedFree = keys.some((k) => FREE.has(k) && k === missing && (k === "stx" ? stxFree : BigInt(w[k].atomic)) > 0n);
        const want = unpricedFree ? null : Math.round(parts.reduce((s, b) => s + b.usd, 0) * 100) / 100;
        if (got !== want) wrong.push(`mask ${mask} amount ${a} locked ${locked} missing ${missing}: ${got}, wanted ${want}`);
        if (wrong.length > 20) break;
      }
    }
    expect(cases).toBeGreaterThan(50_000);
    expect(wrong).toEqual([]);
  });
});
