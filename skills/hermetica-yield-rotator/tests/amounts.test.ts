/**
 * This skill's two signing headlines say the exact amount.
 *
 * Run it with:
 *   bun test skills/hermetica-yield-rotator/tests/amounts.test.ts
 * or through `tools/run-all-tests.sh`, which runs every file in the suite.
 *
 * ## Why
 *
 * Both headlines used `toHuman(...).toFixed(2)` until 24 September. USDh has
 * eight decimal places, so that threw six of them away: a stake of 3.45401878
 * USDh announced itself as "3.45 USDh" on the line somebody reads before
 * signing. Smaller than the hundred million fold error the engine had the same
 * day, and the same thing in kind, because the figure on the signing screen was
 * not the figure being signed.
 *
 * This is the first test file this skill has ever had. Review pointed out that
 * reverting either call to `toFixed(2)` failed nothing at all, which is the
 * whole reason the defect survived as long as it did.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { exact } from "../hermetica-yield-rotator.ts";

/** USDh and sUSDh both carry eight decimal places. */
const USDH_DECIMALS = 8;

describe("exact", () => {
  test("keeps every decimal place, which toFixed(2) did not", () => {
    // The owner's real USDh balance after the stake on 24 September. Under the
    // old helper this read "3.45 USDh" and lost six places.
    expect(exact(345_401_878n, USDH_DECIMALS)).toBe("3.45401878");
  });

  test("a whole amount stays whole, with no decimal point grown onto it", () => {
    expect(exact(1_000_000_000n, USDH_DECIMALS)).toBe("10");
    expect(exact(500_000_000n, USDH_DECIMALS)).toBe("5");
  });

  test("the smallest unit there is does not round away to nothing", () => {
    // toFixed(2) turned this into "0.00", a claim that nothing is moving.
    expect(exact(1n, USDH_DECIMALS)).toBe("0.00000001");
  });

  test("zero is zero", () => {
    expect(exact(0n, USDH_DECIMALS)).toBe("0");
  });

  test("trailing zeros are trimmed but leading ones inside the fraction are not", () => {
    // 0.00500000 must read as 0.005, and 0.00000500 as 0.000005. Dropping the
    // pad rather than only the trailing zeros would turn the second into 0.5.
    expect(exact(500_000n, USDH_DECIMALS)).toBe("0.005");
    expect(exact(500n, USDH_DECIMALS)).toBe("0.000005");
  });

  test("an amount past the safe integer range is still exact, because it stays a bigint", () => {
    // 100,000 USDh. Routed through a JavaScript number this would already have
    // lost places before any formatting happened.
    expect(exact(10_000_000_000_000n, USDH_DECIMALS)).toBe("100000");
    expect(exact(12_345_678_901_234_567n, USDH_DECIMALS)).toBe("123456789.01234567");
  });

  test("it works at other decimal counts, not just eight", () => {
    expect(exact(1_500_000n, 6)).toBe("1.5");
    expect(exact(42n, 0)).toBe("42");
  });
});

describe("the headlines themselves", () => {
  test("both are built from exact(), never from a rounded figure", async () => {
    // A source check, deliberately, and it is not standing in for a behaviour
    // test: the builders it would take to drive are not exported and the cases
    // above already prove the formatter. What this pins is the WIRING, which is
    // the half that was wrong.
    const src = await Bun.file(new URL("../hermetica-yield-rotator.ts", import.meta.url)).text();
    const headlines = src.split("\n").filter((l) => l.includes("description:") && l.includes("amountRaw"));
    expect(headlines.length, "expected the stake and unstake headlines").toBe(2);
    for (const line of headlines) {
      expect(line).toContain("exact(amountRaw, USDH_DECIMALS)");
      expect(line).not.toContain("toFixed");
    }
  });
});

describe("the refusals and the summaries", () => {
  const src = readFileSync(new URL("../hermetica-yield-rotator.ts", import.meta.url), "utf8");

  test("no SIGNING description and no balance refusal rounds an amount", () => {
    // Deliberately narrow, and the narrowness is the point.
    //
    // A first version of this asserted that no line containing `toFixed(2)`
    // could also name a coin. It flagged fourteen sites that are perfectly
    // correct: recommendation and rotate-action prose like "3.45 sUSDh staked.
    // Yield accruing." Rounding an amount in advisory text is fine, because
    // nothing there is a figure somebody is about to sign or a comparison that
    // has to hold. An over-broad sweep that calls correct output a defect is the
    // same mistake as the regex review threw out of `amounts-in-words.test.ts`
    // on 24 September, so this one covers only the two places where rounding IS
    // a defect:
    //
    //   `description:` is the headline of a signing card, where the figure must
    //   be the figure in the transaction.
    //
    //   a refusal comparing two amounts must state both exactly, or it can print
    //   "3.45 exceeds 3.45" and refuse while explaining nothing.
    const COINS = /\b(USDh|sUSDh|USDCx|aeUSDC|sBTC|STX)\b/;
    const offenders = src.split("\n")
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      .filter(({ line }) => !line.startsWith("*") && !line.startsWith("//"))
      // "exceeds" alone also catches "APR exceeds APY", where two decimals is the
      // RIGHT way to write a percentage. A balance comparison is the amount case.
      .filter(({ line }) => line.includes("description:") || (line.includes("exceeds") && line.includes("balance")))
      .filter(({ line }) => line.includes("toFixed") && COINS.test(line));
    expect(offenders.map((o) => `${o.n}: ${o.line}`)).toEqual([]);
  });

  test("the insufficient balance refusals state BOTH figures exactly", () => {
    const refusals = src.split("\n").filter((l) => l.includes("exceeds") && l.includes("balance"));
    expect(refusals.length, "expected the stake and unstake balance refusals").toBe(2);
    for (const line of refusals) {
      // Both sides through `exact`, not just the amount. Rounding only the
      // balance would leave the same useless "3.45 exceeds 3.45".
      expect((line.match(/exact\(/g) ?? []).length).toBe(2);
      expect(line).not.toContain("toFixed");
    }
  });

  test("the documented refusal text matches what the code actually prints", () => {
    // The README and SKILL.md quoted the two decimal shape. A generated example
    // that no longer matches the code is how a doc starts lying, and these two
    // are what a reviewer reads instead of running it.
    const printed = `Amount ${exact(50_000_000_000n, USDH_DECIMALS)} USDh exceeds wallet balance ${exact(0n, USDH_DECIMALS)} USDh`;
    expect(printed).toBe("Amount 500 USDh exceeds wallet balance 0 USDh");
    // The docs quote this example more than once (four times in README, twice in
    // SKILL.md), so `toContain` passed with one block regenerated and the others
    // forgotten, which is the ordinary way a doc half updates. Review scored that
    // at 60.
    //
    // The fix is NOT to hardcode those counts, which would break the moment
    // somebody legitimately adds or removes an example. The property that
    // actually matters is that NO stale example survives anywhere, so the old
    // shape must appear zero times and the new one at least once.
    const stale = "exceeds wallet balance 0.00";
    for (const doc of ["README.md", "SKILL.md"]) {
      const text = readFileSync(new URL(`../${doc}`, import.meta.url), "utf8");
      expect(text.split(stale).length - 1, `${doc} still quotes the two decimal refusal`).toBe(0);
      expect(text.split(printed).length - 1, `${doc} quotes no current refusal`).toBeGreaterThan(0);
    }
  });
});
