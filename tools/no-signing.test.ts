/**
 * No skill in this library signs, broadcasts, or touches a wallet's secrets.
 *
 * Every write command here returns an unsigned plan that the person checks and signs in their
 * own wallet. This test reads every .ts, .tsx, .mts, .cts, .js, .jsx, .mjs and .cjs file under
 * skills/ and fails on a line that:
 *   - names a known call that builds, signs or broadcasts a transaction (`makeContractCall` and
 *     its siblings, `TransactionSigner`, `signTransaction`, any other `sign...(` call, `.sign(`,
 *     `broadcastTransaction`), or the node's broadcast endpoint, `/v2/transactions`;
 *   - imports `@stacks/wallet-sdk` or `@stacks/encryption`, or names a wallet file;
 *   - mentions a private key, a secret key, a mnemonic, a seed or recovery phrase, a password or
 *     a passphrase, in code or in a comment;
 *   - reads the environment other than `process.env.HIRO_API`, `process.env.HOME` and
 *     `process.env.EMERGENCY_EXIT_TEST_HOME`, or hands it on other than as `env: { ...process.env`
 *     to a program it starts (the removed signing code took its key from the environment, and a
 *     list of names cannot cover every name a key could be given);
 *   - starts another program, through `child_process`, an `exec`/`spawn` call, Bun's shell, an
 *     import of "bun", or `Bun.spawn`/`Bun.spawnSync` in any shape but the one below.
 *
 * Authors: comments are read too, so a sentence such as "this skill never asks for a password"
 * belongs in the skill's manuals (SKILL.md, AGENT.md, README.md), not in its code.
 *
 * What it allows. `Bun.spawn(["bun", "run", <name>, ...])` and `Bun.spawnSync`, with or without
 * `{ cmd: ... }`, where <name> is a variable, not a quoted string: that is how the skills' own
 * tests start their skill's command line. The test does not check what that variable holds. A
 * method `.exec(` (a regular expression's) and `Math.sign(` are not counted.
 *
 * What it does not read: shell or Python files, and anything under a node_modules folder. There
 * are none of either under skills/ today.
 *
 * It is a list of names, not a proof: code that builds a forbidden name at run time would pass.
 * It catches what signing code in this library has looked like, and the plain ways to reach it.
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
  {
    why: "signs",
    pattern: /\b(senderKey|TransactionSigner|signWithKey)\b|\bsign[A-Z]\w*\s*\(|(?<!\bMath)\.sign\s*\(/,
  },
  { why: "broadcasts a transaction", pattern: /\bbroadcastTransaction\b|\/v2\/transactions(?!\/)/ },
  { why: "imports a wallet or encryption package", pattern: /@stacks\/(wallet-sdk|encryption)\b/ },
  { why: "opens a wallet file", pattern: /keystore|wallets\.json|(^|[\/"'`~])\.aibtc\b/i },
  { why: "mentions a private or secret key", pattern: /(private|secret)_?key/i },
  { why: "mentions a recovery phrase", pattern: /mnemonic|recovery[ _-]?phrase|seed[ _-]?phrase/i },
  // Case sensitive on purpose: `seed` inside `baseEdge` or `seededRandom` is not a seed.
  { why: "mentions a seed", pattern: /(?<![A-Za-z])seed(?![a-z])|[a-z]Seed(?![a-z])|SEED/ },
  { why: "mentions a password", pattern: /password|passphrase/i },
  {
    why: "starts another program",
    pattern:
      /\bchild_process\b|(?<![.\w$])(exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(|(?<!\bBun)\.(execSync|execFile|execFileSync|spawn|spawnSync)\s*\(|\bBun\s*\.\s*\$|\bBun\s*\[|=\s*Bun\s*(;|,|\)|$)|from\s*["']bun["']|(import|require)\s*\(\s*["']bun["']\s*\)/,
  },
];

/** The environment names a skill may read. */
const ENV_ALLOWED = new Set(["HIRO_API", "HOME", "EMERGENCY_EXIT_TEST_HOME"]);
const PROCESS_ENV = /\bprocess\s*\.\s*env\b/g;
const OTHER_ENV = /\bBun\s*\.\s*env\b|\bimport\s*\.\s*meta\s*\.\s*env\b|\bprocess\s*\[|\bDeno\s*\.\s*env\b/;

/** True when a line reads the environment other than by an allowed name, or hands it on other than to a child. */
function envHits(line: string): boolean {
  if (OTHER_ENV.test(line)) return true;
  for (const m of line.matchAll(PROCESS_ENV)) {
    const name = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(line.slice(m.index! + m[0].length));
    if (name && ENV_ALLOWED.has(name[1])) continue;
    if (/\benv\s*:\s*\{\s*\.\.\.\s*$/.test(line.slice(0, m.index))) continue;
    return true;
  }
  return false;
}

/** `Bun.spawn` or `Bun.spawnSync`, checked over the whole file because the program is often on the next line. */
const BUN_SPAWN = /\bBun\s*\.\s*spawn(Sync)?\b/g;
/** What must follow: a call whose program is `bun run <a variable>`. */
const BUN_RUN = /^\s*\(\s*(\{\s*cmd\s*:\s*)?\[\s*["']bun["']\s*,\s*["']run["']\s*,\s*[A-Za-z_$][\w$]*\s*[,\]]/;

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
    if (envHits(line)) hits.push(`${file}:${i + 1} reads the environment: ${line.trim()}`);
  });
  for (const m of text.matchAll(BUN_SPAWN)) {
    const after = m.index! + m[0].length;
    if (!BUN_RUN.test(text.slice(after, after + 200))) {
      const line = text.slice(0, m.index).split("\n").length;
      hits.push(`${file}:${line} starts a program other than bun run on a variable: ${lines[line - 1].trim()}`);
    }
  }
  return hits;
}

/** One line of each kind the test exists to catch. Each must be caught on its own. */
const MUST_CATCH = [
  "makeContractCall(o)",
  "broadcastTransaction(t)",
  "w.signTransaction(tx)",
  "signMessageHashRsv({ message: h, key: k })",
  "ecc.signSchnorr(h, k)",
  "k.sign(h)",
  'fetch(u + "/v2/transactions", { method: "POST" })',
  'import "@stacks/wallet-sdk"',
  'const f = join(home, ".aibtc", "w.json")',
  "const k = process.env.PRIVATE_KEY",
  "const k = process.env.STACKS_KEY",
  'const k = process.env["HIRO_API"]',
  "const { WIF } = process.env",
  "const e = { ...process.env }",
  "const k = Bun.env.KEY",
  "const walletPassword = 1",
  "process.env.WALLET_PASSWORD",
  "const p = passphrase",
  "const SEED_PHRASE = x",
  "const seed = x",
  "const m = fromSeed(x)",
  'import "node:child_process"',
  'execFileSync("sh")',
  "const s = Bun.spawn; s(cmd)",
  'Bun["spawn"](cmd)',
  'const b = await import("bun")',
  'const b = require("bun")',
  "const { spawn } = Bun;",
];

/** Read-only code the patterns must leave alone, so nobody is tempted to weaken them. */
const MUST_PASS = [
  "const n = Math.sign(d);",
  "const r = /x/.exec(s);",
  'db.exec("x");',
  "function sign(n: number) { return n; }",
  "const baseEdge = parseEdges(responseEdges);",
  "const r = seededRandom(1);",
  "const t = await fetch(`${api}/v2/transactions/unconfirmed/${id}`);",
  "const api = process.env.HIRO_API || d;",
  "process.env.HOME = process.env.EMERGENCY_EXIT_TEST_HOME ??= dir;",
  'Bun.spawn(["bun", "run", cli, "scan"], { env: { ...process.env, HIRO_API: u } });',
  'Bun.spawn(["bun", "run", engine, ...args]);',
  'Bun.spawnSync({\n  cmd: ["bun", "run", enginePath,\n  "deploy"],\n});',
];

describe("no skill signs, broadcasts or reads a wallet's secrets", () => {
  const files = codeFiles(SKILLS);
  const sources = files.map((f) => ({ file: relative(ROOT, f), text: readFileSync(f, "utf-8") }));

  test("the scan reaches the skills' code", () => {
    // A walk that found nothing, or read every file as empty, would pass the check below.
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith(join("hodlmm-move-liquidity", "hodlmm-move-liquidity.ts")))).toBe(true);
    expect(sources.every((s) => s.text.length > 0)).toBe(true);
    expect(sources.find((s) => s.file.endsWith("hodlmm-move-liquidity.ts"))!.text).toContain("move-liquidity-multi");
  });

  test("the spawn check tells bun run on a variable apart from anything else", () => {
    // Without this, a BUN_RUN that matched everything would let any program through unseen.
    expect(hitsIn("a.ts", 'Bun.spawn(["bun", "run", f, "scan"])')).toEqual([]);
    expect(hitsIn("a.ts", 'Bun.spawnSync({\n  cmd: ["bun", "run", f,\n  "deploy"],\n})')).toEqual([]);
    expect(hitsIn("a.ts", 'Bun.spawn(["sh", "-c", "x"])')).toHaveLength(1);
    expect(hitsIn("a.ts", 'Bun.spawnSync({ cmd: ["bun", "-e", "x"] })')).toHaveLength(1);
    expect(hitsIn("a.ts", 'Bun.spawn(["bun", "run", "sh", "-c", "x"])')).toHaveLength(1);
    expect(hitsIn("a.ts", "const r = /x/.exec(s); const n = Math.sign(d);")).toEqual([]);
  });

  test("the list still bites, and leaves read-only code alone", () => {
    // Without this, an emptied pattern list, or one narrowed too far, would pass every case.
    expect(MUST_CATCH.filter((line) => hitsIn("a.ts", line).length === 0)).toEqual([]);
    expect(MUST_PASS.filter((line) => hitsIn("a.ts", line).length > 0)).toEqual([]);
  });

  test("no code file under skills/ matches a forbidden pattern", () => {
    const hits: string[] = [];
    for (const { file, text } of sources) hits.push(...hitsIn(file, text));
    expect(hits).toEqual([]);
  });
});
