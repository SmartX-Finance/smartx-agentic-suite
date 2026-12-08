/**
 * No skill in this library signs, broadcasts, or touches a wallet's secrets.
 *
 * Every write command here returns an unsigned plan that the person checks and signs in their
 * own wallet. This test reads every code file under skills/ (.ts, .tsx, .mts, .cts, .js, .jsx,
 * .mjs, .cjs) and fails on a line that:
 *   - names a known call that builds, signs or broadcasts a transaction (`makeContractCall` and
 *     its siblings, `signTransaction`, `.sign(`, `TransactionSigner`, `broadcastTransaction`),
 *     or the node's broadcast endpoint, `/v2/transactions`;
 *   - imports `@stacks/wallet-sdk` or `@stacks/encryption`, or names a wallet file;
 *   - mentions a private key, a secret key, a mnemonic, a seed or recovery phrase, or a
 *     password, in code or in a comment;
 *   - starts another program, through `child_process`, a bare `exec`/`spawn` call, Bun's shell,
 *     or `Bun.spawn` running anything other than `bun run <file>`.
 *
 * It is a list of names, not a proof: code that builds a forbidden name at run time would pass.
 * It catches what signing code in this library has looked like, and the plain ways to reach it.
 *
 * One narrowing, so the skills' own tests can run: `Bun.spawn` and `Bun.spawnSync` are allowed
 * when the program is `bun run` on a file, which is how those tests start their skill's
 * command line. A file under skills/ that they run is read by this test like any other. And
 * `Math.sign(` is not a signing call.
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
  { why: "signs", pattern: /\b(senderKey|TransactionSigner|signWithKey|signTransaction)\b|(?<!\bMath)\.sign\s*\(/ },
  { why: "broadcasts a transaction", pattern: /\bbroadcastTransaction\b|\/v2\/transactions\b/ },
  { why: "imports a wallet or encryption package", pattern: /@stacks\/(wallet-sdk|encryption)\b/ },
  { why: "opens a wallet file", pattern: /keystore|wallets\.json|(^|[\/"'`~])\.aibtc\b/i },
  { why: "mentions a private or secret key", pattern: /(private|secret)_?key/i },
  { why: "mentions a recovery phrase", pattern: /mnemonic|seed|recovery[ _-]?phrase/i },
  { why: "mentions a password", pattern: /\bpassword\b/i },
  {
    why: "starts another program",
    pattern: /\bchild_process\b|(?<![.\w$])(exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(|\bBun\.\$|from\s*["']bun["']/,
  },
];

/** `Bun.spawn(` or `Bun.spawnSync(`, checked over the whole file because the program is often on the next line. */
const BUN_SPAWN = /\bBun\.spawn(Sync)?\s*\(/g;
/** What follows the opening bracket when the program is `bun run <file>`. */
const BUN_RUN = /^\(\s*(\{\s*cmd\s*:\s*)?\[\s*["']bun["']\s*,\s*["']run["']\s*,/;

/** Every code file under `dir`, skipping installed packages. */
function codeFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...codeFiles(path));
    else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(name)) found.push(path);
  }
  return found;
}

/** Every forbidden line in one file's text, as `path:line why: text`. */
function hitsIn(file: string, text: string): string[] {
  const hits: string[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const { why, pattern } of FORBIDDEN) {
      if (pattern.test(line)) hits.push(`${file}:${i + 1} ${why}: ${line.trim()}`);
    }
  });
  for (const m of text.matchAll(BUN_SPAWN)) {
    const open = m.index! + m[0].length - 1;
    if (!BUN_RUN.test(text.slice(open, open + 200))) {
      const line = text.slice(0, m.index).split("\n").length;
      hits.push(`${file}:${line} starts a program other than bun run: ${lines[line - 1].trim()}`);
    }
  }
  return hits;
}

describe("no skill signs, broadcasts or reads a wallet's secrets", () => {
  const files = codeFiles(SKILLS);

  test("the scan reaches the skills' code", () => {
    // A walk that found nothing would pass the check below without reading a line.
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith(join("hodlmm-move-liquidity", "hodlmm-move-liquidity.ts")))).toBe(true);
  });

  test("the spawn check tells bun run apart from anything else", () => {
    // Without this, a BUN_RUN that matched everything would let any program through unseen.
    expect(hitsIn("a.ts", 'Bun.spawn(["bun", "run", f, "scan"])')).toEqual([]);
    expect(hitsIn("a.ts", 'Bun.spawnSync({\n  cmd: ["bun", "run", f,\n  "deploy"],\n})')).toEqual([]);
    expect(hitsIn("a.ts", 'Bun.spawn(["sh", "-c", "x"])')).toHaveLength(1);
    expect(hitsIn("a.ts", 'Bun.spawnSync({ cmd: ["bun", "-e", "x"] })')).toHaveLength(1);
    expect(hitsIn("a.ts", "const r = /x/.exec(s); const n = Math.sign(d);")).toEqual([]);
  });

  test("no code file under skills/ matches a forbidden pattern", () => {
    const hits: string[] = [];
    for (const file of files) hits.push(...hitsIn(relative(ROOT, file), readFileSync(file, "utf-8")));
    expect(hits).toEqual([]);
  });
});
