/**
 * No skill in this library signs, broadcasts, or touches a wallet's secrets.
 *
 * Every write command here returns an unsigned plan that the person checks and signs in their
 * own wallet. This test reads every code file under skills/ and fails if one of them builds or
 * broadcasts a signed transaction, imports a wallet or encryption package, or reads a private
 * key, a recovery phrase or a wallet password. The patterns are the ones `hodlmm-move-liquidity`
 * used before its `run` and `auto` commands were removed on 8 December 2026.
 *
 * It lives in tools/, not skills/, so its own list of patterns is not counted as a hit.
 * `tools/run-all-tests.sh` runs it with the skills' tests.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(import.meta.dir, "..");
const SKILLS = join(ROOT, "skills");

const FORBIDDEN: { why: string; pattern: RegExp }[] = [
  { why: "builds a signed transaction", pattern: /\bmake(ContractCall|STXTokenTransfer|ContractDeploy)\b/ },
  { why: "signs with a key", pattern: /\b(senderKey|TransactionSigner|signWithKey)\b/ },
  { why: "broadcasts a transaction", pattern: /\bbroadcastTransaction\b/ },
  { why: "imports a wallet or encryption package", pattern: /@stacks\/(wallet-sdk|encryption)\b/ },
  { why: "reads a private key", pattern: /private_?key/i },
  { why: "reads a recovery phrase", pattern: /mnemonic/i },
  { why: "reads a wallet password", pattern: /\bpassword\b/i },
];

/** Every .ts and .js file under `dir`, skipping installed packages. */
function codeFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...codeFiles(path));
    else if (/\.(ts|js|mjs|cjs)$/.test(name)) found.push(path);
  }
  return found;
}

describe("no skill signs, broadcasts or reads a wallet's secrets", () => {
  const files = codeFiles(SKILLS);

  test("the scan reaches the skills' code", () => {
    // A walk that found nothing would pass the check below without reading a line.
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith(join("hodlmm-move-liquidity", "hodlmm-move-liquidity.ts")))).toBe(true);
  });

  test("no code file under skills/ matches a forbidden pattern", () => {
    const hits: string[] = [];
    for (const file of files) {
      readFileSync(file, "utf-8").split("\n").forEach((line, i) => {
        for (const { why, pattern } of FORBIDDEN) {
          if (pattern.test(line)) hits.push(`${relative(ROOT, file)}:${i + 1} ${why}: ${line.trim()}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });
});
