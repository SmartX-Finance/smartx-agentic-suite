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
 * itself to one verified below its backing. It checks words, so it is a guard and not a proof: a sentence that says
 * the same with none of these words passes.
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
const LEAVING = /\b(?:exit(?:s|ed|ing)?|emergency|withdraw immediately|trigger withdrawals|withdrawal (?:recommended|commands?|ready)|get out)\b/i;
/** RED said as what a reading is not: "never RED", "not a false `RED`", "never reported as RED". */
const NOT_RED = /\b(?:never|not)(?: a| reported as| read as)?(?: false)? `?RED\b`?/g;
/** Which RED: the missing reserve named, or the statement limited to one verified below its backing. */
const WHICH = /reserve_left_address|\bmissing\b|verified below its backing|verified short/;

/** A manual's statements: each table row whole, every other line cut into sentences. */
export function statements(text: string): string[] {
  return text.split("\n").flatMap((line) => (line.trimStart().startsWith("|") ? [line] : line.split(/(?<=[.!?])\s+/)));
}

/** The statements that tie RED to leaving without saying which RED. */
export function unqualified(text: string): string[] {
  return statements(text).filter((s) => /\bRED\b/.test(s.replace(NOT_RED, "")) && LEAVING.test(s) && !WHICH.test(s));
}

describe("what a RED reserve leads to, in every manual", () => {
  test("the rule catches the two sentences it was written for, and passes them once they say which RED", () => {
    const old = [
      "- **PoR RED blocks every write that adds sBTC exposure**: suggests emergency withdrawal",
      "- **PoR RED blocks every write that adds sBTC exposure**: suggests `emergency` instead. **PoR DATA_UNAVAILABLE blocks the same writes** and says why, suggesting nothing",
      "| < 99.5% after that count | RED | Refuse writes that add sBTC exposure, emergency withdrawal recommended; withdraw and repay go through |",
      "The emergency exit skill imports `runAudit()` from this skill to trigger withdrawals when the reserve signal is RED.",
    ];
    for (const line of old) expect([line, unqualified(line).length]).toEqual([line, 1]);
    const said = [
      "- **PoR RED blocks every write that adds sBTC exposure**: suggests emergency withdrawal when the reserve was verified below its backing, and nothing when it is only missing from its address",
      "| RED, `reserve_left_address: true` | No (>2h) | EXIT | Out of range too long, on range grounds. |",
      "A withdrawal still settling reads YELLOW, never RED.",
      "PoR signal is RED, YELLOW, or DATA_UNAVAILABLE -> refuse every write except `withdraw` and `repay`",
      "Any RED | **BLOCKED**: specific reason provided",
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
