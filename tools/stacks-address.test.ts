/**
 * Where a skill reads the Stacks chain is an address it checks before it reads.
 *
 * Run from the suite root: bun test tools/stacks-address.test.ts
 *
 * Plain version: `HIRO_API` lets whoever runs a skill point its chain reads at their own hop in front of Hiro. The
 * answers decide what a person is told they hold and what they are asked to sign, so over plain http anyone on the way
 * could change them. Only https is taken, or plain http to the same machine, which is how SmartX hands a skill its own
 * hop. Drives each skill's real command: the address is fixed when the file loads.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const SKILLS = new URL("../skills/", import.meta.url).pathname;
const sources = await Promise.all(
  readdirSync(SKILLS, { recursive: true }).map(String)
    .filter((f) => f.endsWith(".ts") && !/(?:^|\/)(?:tests|node_modules)\//.test(f)).sort()
    .map(async (f) => ({ file: f, text: await Bun.file(join(SKILLS, f)).text() })),
);
const takers = sources.filter((s) => s.text.includes("process.env.HIRO_API"));

/** The function that checks the address, as each skill carries it. */
const rule = (text: string) => {
  const from = text.indexOf("function stacksApi(address: string): string {");
  return from < 0 ? null : text.slice(from, text.indexOf("\n}\n", from) + 3);
};

const REFUSED = [
  "http://api.mainnet.hiro.so", "http://10.0.0.5:3999", "http://127.0.0.1.example.com", "http://localhost.example.com",
  "http://127.0.0.1@example.com", "https://name@example.com", "https://example.com/?x=1", "https://example.com/#x",
  "ftp://127.0.0.1", "file:///etc/hosts", "api.mainnet.hiro.so", "127.0.0.1:3999", "not an address",
];
const TAKEN: [string, string][] = [
  ["https://api.mainnet.hiro.so", "https://api.mainnet.hiro.so"], ["https://hop.example.com/stacks/", "https://hop.example.com/stacks"],
  ["http://127.0.0.1:41207", "http://127.0.0.1:41207"], ["http://localhost:41207/", "http://localhost:41207"], ["http://[::1]:41207", "http://[::1]:41207"],
];

describe("the address of the Stacks chain", () => {
  test("every skill that takes one takes it through the same rule, and only there", () => {
    expect(takers.map((s) => s.file)).toEqual([
      "hodlmm-move-liquidity/hodlmm-move-liquidity.ts", "stacks-alpha-engine/stacks-alpha-engine.ts",
      "zbg-yield-scout/zbg-yield-scout.ts", "zest-collateral-withdraw/zest-collateral-withdraw.ts",
    ]);
    const rules = takers.map((s) => rule(s.text));
    expect(rules[0]).toContain("throw new Error(");
    expect(new Set(rules).size).toBe(1);
    for (const s of takers) {
      expect([s.file, s.text.split("process.env.HIRO_API").length - 1]).toEqual([s.file, 1]);
      expect(s.text).toMatch(/^const HIRO_API\s*= stacksApi\(process\.env\.HIRO_API \|\| "https:\/\/[a-z.]+"\);$/m);
    }
  });

  test("the rule itself: https, or http on this machine; nothing that carries a name, a query or a fragment", () => {
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`${rule(takers[0].text)}; export { stacksApi };`);
    const stacksApi = new Function(`${js.replace(/export\s*\{[^}]*\};?/, "")}; return stacksApi;`)() as (a: string) => string;
    const wrong: string[] = [];
    for (const a of REFUSED) {
      try { wrong.push(`${a}: taken as ${stacksApi(a)}`); } catch (e) { if (!/^HIRO_API must be an https address/.test((e as Error).message)) wrong.push(`${a}: ${(e as Error).message}`); }
    }
    for (const [a, want] of TAKEN) if (stacksApi(a) !== want) wrong.push(`${a}: ${stacksApi(a)}, want ${want}`);
    expect(wrong).toEqual([]);
  });

  test("each skill's own command stops before it reads anything when the address is plain http to somewhere else, and says what to set", async () => {
    const results = await Promise.all(takers.map(async (s) => {
      const p = Bun.spawn(["bun", "run", join(SKILLS, s.file), "doctor"], { env: { ...process.env, HIRO_API: "http://hop.example.com" }, stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { file: s.file, code: await p.exited, out, said: err.includes("HIRO_API must be an https address, or http on this machine") };
    }));
    expect(results).toEqual(takers.map((s) => ({ file: s.file, code: 1, out: "", said: true })));
  }, 60_000);
});
