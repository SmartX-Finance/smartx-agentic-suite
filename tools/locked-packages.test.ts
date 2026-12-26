/**
 * The packages these skills run on are the ones reviewed here, and nothing else is ever fetched to run them.
 *
 * Run from the suite root: bun test tools/locked-packages.test.ts
 *
 * Plain version: the skills import a few packages, and until December 2026 this library did not say which versions.
 * bun answers an import it cannot find by downloading the newest version and running it, so a person following the
 * README could run code nobody here had read. Now the exact versions are in package.json, their contents are in
 * bun.lock, and bunfig.toml turns the download off.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("../", import.meta.url).pathname;
const pkg = await Bun.file(join(ROOT, "package.json")).json();
const lock = await Bun.file(join(ROOT, "bun.lock")).text();

describe("the packages", () => {
  test("every package is an exact version, and the lock holds that version with its contents' hash", () => {
    expect(Object.keys(pkg).filter((k) => /dependencies/i.test(k))).toEqual(["dependencies"]);
    for (const [name, version] of Object.entries(pkg.dependencies as Record<string, string>)) {
      expect([name, /^\d+\.\d+\.\d+$/.test(version)]).toEqual([name, true]);
      expect(lock).toContain(`"${name}": "${version}"`);
      expect(lock).toMatch(new RegExp(`"${name}": \\["${name}@${version.replaceAll(".", "\\.")}", "", \\{.*\\}, "sha512-[A-Za-z0-9+/=]+"\\]`));
    }
  });

  test("every package a skill or a test imports is listed, and nothing else but the one @stacks/transactions brings", async () => {
    const files = ["skills", "tools"].flatMap((d) => readdirSync(join(ROOT, d), { recursive: true }).map((f) => join(d, String(f))))
      .filter((f) => f.endsWith(".ts") && !f.includes("node_modules"));
    expect(files.length).toBeGreaterThan(30);
    const used = new Set<string>();
    const scan = new Bun.Transpiler({ loader: "ts" });
    for (const f of files) for (const { path } of scan.scanImports((await Bun.file(join(ROOT, f)).text()).replace(/^#!.*/, ""))) {
      if (path.startsWith(".") || path.startsWith("/") || path.startsWith("node:") || path.startsWith("bun:") || builtinModules.includes(path)) continue;
      used.add(path.split("/").slice(0, path.startsWith("@") ? 2 : 1).join("/"));
    }
    // @stacks/network is imported by @stacks/transactions, not here: listed so the two stay at one version.
    expect([...used, "@stacks/network"].sort()).toEqual(Object.keys(pkg.dependencies).sort());
    expect(pkg.dependencies["@stacks/network"]).toBe(pkg.dependencies["@stacks/transactions"]);
  });

  test("nothing is downloaded to run a skill: an import that is not installed is an error", async () => {
    expect((await Bun.file(join(ROOT, "bunfig.toml")).text())).toMatch(/^\[install\]\nauto = "disable"$/m);
    // A folder with this bunfig and no packages, where bun would otherwise fetch and run it (checked by hand on 26
    // December 2026: without the bunfig this file ran). The package is one of ours, so nothing unread ever runs here.
    const dir = mkdtempSync(join(tmpdir(), "no-download-"));
    try {
      writeFileSync(join(dir, "bunfig.toml"), await Bun.file(join(ROOT, "bunfig.toml")).text());
      writeFileSync(join(dir, "a.ts"), 'import { Command } from "commander@12.1.0"; console.log("ran", typeof Command);');
      const p = Bun.spawn(["bun", "run", "a.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      expect([out, await p.exited]).toEqual(["", 1]);
      expect(err).toMatch(/Cannot find package 'commander@12\.1\.0'/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
