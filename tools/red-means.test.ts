/**
 * No manual says a RED reserve means leave without saying which RED.
 *
 * Run from the suite root: bun test tools/red-means.test.ts
 *
 * Plain version: the reserve check has two kinds of RED. One is bitcoin verified below its backing, and the advice is
 * to leave. The other is a reserve missing from an address it had reached (`reserve_left_address: true`): gone, or
 * moved to a kind of address the check does not know, as in October 2026, when holders of fully backed sBTC were told
 * to exit. The advice there is to add nothing and not to leave on that alone. A manual that says "RED: emergency
 * withdrawal" tells a person, or the agent reading it, to do on the second what is right only on the first.
 *
 * What it reads: every .md file in the library outside node_modules. What it checks: a sentence, list item or table
 * row that names RED beside a word for leaving must also say which RED, by naming the missing reserve or by limiting
 * itself to one verified below its backing. RED counts as named by its word or by its line (99.5%, 0.995, a peg break,
 * sBTC under or below its backing). Leaving counts as exit, emergency, get out, withdraw all, remove liquidity, unwind,
 * pull and leave. A sentence of six words or fewer that says to leave straight after one that names RED is read with
 * it.
 *
 * It checks words, so it is a guard and not a proof. A statement that ties RED to leaving with none of these words
 * passes, and so does one that spreads the two over longer sentences, over two lines, or over a table's heading and
 * its row. The manuals still have to be read.
 *
 * Two manuals keep an older submission as a record below a notice. The record is not held to the rule; the notice
 * above it is held to saying both kinds.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("../", import.meta.url).pathname;
const manuals = readdirSync(ROOT, { recursive: true }).map(String)
  .filter((f) => f.endsWith(".md") && !/(?:^|\/)node_modules\//.test(f)).sort();

/** Where a manual's record of an older submission starts. Above it is today's text, with the notice. */
const RECORD_FROM: Record<string, string> = {
  "skills/hodlmm-emergency-exit/README.md": "\n## History: the Day 5 submission\n",
  "skills/sbtc-proof-of-reserve/README.md": "\n## PR Description\n",
};

/**
 * Words for leaving a position on the reserve's account. Not `withdraw` alone, the engine's command, which goes through
 * on every reading; and not "a withdrawal" alone, which in these manuals is mostly an sBTC withdrawal still settling.
 */
const LEAVING = /\b(?:exit(?:s|ed|ing)?|emergency|withdraw immediately|withdraw (?:from )?all|trigger withdrawals|withdrawal (?:recommended|commands?|ready)|get out|remov(?:e|es|ed|ing) (?:all |the |your )?liquidity|unwind(?:s|ing)?|pull(?:s|ed|ing)?|leav(?:e|es|ing))\b/i;
/**
 * Leaving said as what a reading is not, or as what is left behind: "not a reason to exit", "never an exit", "no
 * withdrawal advice", "nothing here says to exit", "leaves the address under 99.5%". Taken out before LEAVING is
 * looked for.
 */
const NOT_LEAVING = /\b(?:not|never|nor)(?: by itself| on its own| in itself| on that alone)?(?: a| an| any)?(?: reason| advice| finding)?(?: to| that says to)? (?:exit|leave|withdraw all)\b(?: on (?:this|that) alone)?|\b(?:never|not|no)(?: advises?| suggests?)? an? (?:exit|withdrawal)\b|\bno (?:withdrawal|exit)(?: advice| is (?:advised|suggested))?\b|\bnothing here says to exit\b|\bdo not (?:exit|leave) on (?:this|that) alone\b|\bleav(?:e|es|ing) (?:none|nothing|it|the position|the withdrawal|a few|the far bin|the payouts|all \d+ cases|under|the address under)\b/gi;
/** RED said as what a reading is not: "never RED", "not a false `RED`", "never reported as RED". */
const NOT_RED = /\b(?:never|not)(?: a| reported as| read as)?(?: false)? `?RED\b`?/g;
/**
 * RED named by the line it sits under and not by its word: 99.5%, 0.995, a peg break, sBTC under or below its backing.
 * "At least 99.5% of the shares" is the move skill's floor on a leg, not the reserve.
 */
const RED_LINE = /99\.5 ?%(?! of the shares)|\b0\.995\b|\bpeg break|\b(?:under|below) its backing\b/i;
/**
 * Which RED: the missing reserve named, or the statement limited to one verified below its backing. The word "missing"
 * counts only when it is the reserve that is missing: "even if data is missing" does not say which RED.
 */
const WHICH = /reserve_left_address|\b(?:reserve|bitcoin behind sBTC)(?: is| was| only| is only)? missing\b|\bmissing (?:reserve|from (?:its|the signers'?) address)|verified below its backing|verified short/;

/** A manual's statements: each table row whole, every other line cut into sentences. */
export function statements(text: string): string[] {
  return text.split("\n").flatMap((line) => (line.trimStart().startsWith("|") ? [line] : line.split(/(?<=[.!?])\s+/)));
}

const namesRed = (s: string) => /\bRED\b/.test(s.replace(NOT_RED, "")) || RED_LINE.test(s);
const saysLeave = (s: string) => LEAVING.test(s.replace(NOT_LEAVING, ""));
/** A sentence short enough to lean wholly on the one before it: "Run emergency." */
const leansBack = (s: string) => s.trim().split(/\s+/).length <= 6;

/**
 * The statements that tie RED to leaving without saying which RED. On a line of prose, a short sentence that says to
 * leave straight after one that names RED is read with it, and the two are given back as one.
 */
export function unqualified(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split("\n")) {
    const parts = statements(line);
    parts.forEach((s, i) => {
      if (WHICH.test(s)) return;
      if (namesRed(s) && saysLeave(s)) found.push(s);
      const next = parts[i + 1];
      if (namesRed(s) && !saysLeave(s) && next !== undefined && leansBack(next) && saysLeave(next) && !WHICH.test(next)) found.push(`${s} ${next}`);
    });
  }
  return found;
}

describe("what a RED reserve leads to, in every manual", () => {
  test("the rule catches the sentences it was written for, and passes them once they say which RED", () => {
    const old = [
      "- **PoR RED blocks every write that adds sBTC exposure**: suggests emergency withdrawal",
      "- **PoR RED blocks every write that adds sBTC exposure**: suggests `emergency` instead. **PoR DATA_UNAVAILABLE blocks the same writes** and says why, suggesting nothing",
      "| < 99.5% after that count | RED | Refuse writes that add sBTC exposure, emergency withdrawal recommended; withdraw and repay go through |",
      "The emergency exit skill imports `runAudit()` from this skill to trigger withdrawals when the reserve signal is RED.",
      // RED named by its line, and leaving said as "withdraw all": the row that passed the first form of this rule.
      "| sBTC peg break | PoR: reserve ratio < 99.5% after payouts still settling | Withdraw all 4 protocols |",
      "Under 99.5% the agent exits.",
      "A reserve ratio below 0.995 means get out.",
      "If sBTC is below its backing, exit.",
      // Each further word for leaving.
      "On RED, withdraw from all 4 protocols.",
      "On RED, remove liquidity.",
      "RED means unwind the position.",
      "When it reads RED, pull the liquidity.",
      "RED: leave the pool.",
      // "Missing" that is not the reserve does not say which RED.
      "RED: exit, even if data is missing",
    ];
    for (const line of old) expect([line, unqualified(line).length]).toEqual([line, 1]);
    // A short sentence that leans on the one before it is read with it.
    expect(unqualified("It reads RED. Run emergency.")).toEqual(["It reads RED. Run emergency."]);
    expect(unqualified("The ratio is under 99.5%. Leave now.")).toEqual(["The ratio is under 99.5%. Leave now."]);
    const said = [
      "- **PoR RED blocks every write that adds sBTC exposure**: suggests emergency withdrawal when the reserve was verified below its backing, and nothing when it is only missing from its address",
      "| RED, `reserve_left_address: true` | No (>2h) | EXIT | Out of range too long, on range grounds. |",
      "A withdrawal still settling reads YELLOW, never RED.",
      "PoR signal is RED, YELLOW, or DATA_UNAVAILABLE -> refuse every write except `withdraw` and `repay`",
      "Any RED | **BLOCKED**: specific reason provided",
      "| sBTC reserve verified below its backing | PoR: RED without `reserve_left_address` | `emergency`: withdraw from all 4 protocols |",
      "It reads RED, verified below its backing. Run emergency.",
      "| `YELLOW` | reserve_ratio < 0.999, and ≥ 0.995 once payouts are counted | Hold existing positions: do not add new liquidity. Not a reason to exit |",
      "Only what they leave under 0.995 is `RED`.",
      "Each leg asks for at least 99.5% of the shares the core contract is expected to mint, and no coin leaves the wallet.",
      "RED with the reserve missing from its address: add nothing, and do not leave on that alone.",
    ];
    for (const line of said) expect([line, unqualified(line)]).toEqual([line, []]);
  });

  test("no manual ties RED to leaving without saying which RED", async () => {
    expect(manuals.length).toBeGreaterThan(20);
    const wrong: string[] = [];
    for (const file of manuals) {
      const text = await Bun.file(join(ROOT, file)).text();
      const mark = RECORD_FROM[file];
      const today = mark ? text.slice(0, text.indexOf(mark)) : text;
      if (mark && !text.includes(mark)) wrong.push(`${file}: the heading its record starts at is gone`);
      for (const s of unqualified(today)) wrong.push(`${file}: ${s.trim()}`);
    }
    expect(wrong).toEqual([]);
  });

  test("a manual that keeps an older submission says both kinds of RED in the notice above it", async () => {
    for (const [file, mark] of Object.entries(RECORD_FROM)) {
      const text = await Bun.file(join(ROOT, file)).text();
      // The notice itself: the one quoted paragraph above the record that says the text below is the original submission's.
      const notices = text.slice(0, text.indexOf(mark)).split("\n").filter((line) => line.startsWith("> ") && line.includes("original submission's"));
      expect([file, notices.length]).toEqual([file, 1]);
      expect([file, /verified below its backing/.test(notices[0]), /missing from its address/.test(notices[0])]).toEqual([file, true, true]);
    }
  });
});
