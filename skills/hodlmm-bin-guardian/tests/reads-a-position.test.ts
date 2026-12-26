/**
 * The wiring: what the endpoint really sends, and what the skill decides from it.
 *
 * Run it from a checkout with the suite dependencies installed:
 *   bun run skills/hodlmm-bin-guardian/tests/reads-a-position.test.ts
 * Exit code 0 means every case passed. This file is its own runner, which
 * `tools/run-all-tests.sh` reads by that exit code, in the shape of the engine's test file.
 *
 * Why it exists. The sibling test drives the headline function only, and a
 * review proved that is not enough: the skill read `user_liquidity` while the
 * live endpoint sends `userLiquidity`, so every bin parsed as zero and a wallet
 * holding 232 bins was reported as holding nothing. All seven headline cases
 * still passed, because none of them touches the reading. These cases stub the
 * network with the shapes the endpoints actually return and assert what a
 * person is told.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// A state file from an older version of this skill, written before it is imported and dated now. That version read
// it as a rebalance inside its four hour window and refused the alarm case below; nothing in this library ever wrote
// the file, so the check is gone and the file must change nothing.
process.env.HOME = mkdtempSync(`${tmpdir()}/guardian-test-`);
writeFileSync(`${process.env.HOME}/.hodlmm-guardian-state.json`, JSON.stringify({ last_rebalance_at: new Date().toISOString() }));

const { runGuardian } = await import("../hodlmm-bin-guardian.ts");

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, detail: string) => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}\n        ${detail}`); }
};

/** Answer these URLs, and make any other URL a loud failure rather than a hang. */
type Stub = {
  activeBinId?: unknown;
  /** The active bin's price, as the bins endpoint gives it. */
  binPrice?: unknown;
  /** Changes made to the pool's row in Bitflow's app list, or "down" (HTTP 503), or "absent" (no such row). */
  app?: ((row: any) => void) | "down" | "absent";
  /** The fee endpoint's body, or "down" (HTTP 503). */
  fee?: unknown;
  /** The pool's fee as the pool list gives it. */
  totalFeeBps?: unknown;
};

function stubFetch(userBins: { status?: number; body?: unknown }, opts: Stub = {}) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (url.includes("/positions/")) {
      return json(userBins.body ?? {}, userBins.status ?? 200);
    }
    if (url.includes("/api/quotes/v1/pools")) {
      return json({ pools: [{ pool_id: "dlmm_1", pool_name: "sBTC-USDCx-LP", token_x: "X", token_y: "Y", bin_step: 10, active_bin: 653,
        ...("totalFeeBps" in opts ? { x_total_fee_bps: opts.totalFeeBps } : { x_total_fee_bps: "30" }) }] });
    }
    if (url.includes("/api/quotes/v1/bins/")) {
      // 67900000000 raw with 8 and 6 decimals is 67900 USD, matching the price
      // below, so the slippage gate passes and cannot colour these results.
      return json({ active_bin_id: "activeBinId" in opts ? opts.activeBinId : 653, 
        bins: [{ bin_id: 653, price: "binPrice" in opts ? opts.binPrice : "67900000000" }] });
    }
    if (url.includes("/api/app/v1/pools")) {
      if (opts.app === "down") return json({}, 503);
      const row = { poolId: "dlmm_1", tvlUsd: 367777, volumeUsd1d: 1722441, apr24h: 166.19,
        tokens: { tokenX: { contract: "X", priceUsd: 67900, decimals: 8 }, tokenY: { contract: "Y", priceUsd: 1, decimals: 6 } } };
      if (typeof opts.app === "function") opts.app(row);
      return json({ data: opts.app === "absent" ? [] : [row] });
    }
    if (url.includes("/v2/fees/transfer")) return opts.fee === "down" ? json({}, 503) : json("fee" in opts ? opts.fee : 6);
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

const WALLET = "SP1BXRXA0Z67MB6G31FP1R52ZX5GQTZ5008KZG77A";

async function guardian(userBins: { status?: number; body?: unknown }, opts: Stub = {}) {
  const restore = stubFetch(userBins, opts);
  try { return await runGuardian(WALLET, "dlmm_1"); }
  finally { restore(); }
}

// The live shape, as measured on 11 September 2026: camelCase liquidity with
// numeric ids. One earlier run printed an id as the string "526" and later
// probes returned numbers, and the payload names more than one data source, so
// both spellings are read; the string case below is that unreproduced form. The
// 404 body is the live one too: `detail`, not `message`, which an earlier
// version of this file guessed wrong.
const holderCamel = { bins: [
  { bin_id: "652", price: "67800000000", userLiquidity: 228056485 },
  { bin_id: "653", price: "67900000000", userLiquidity: 251243853 },
  { bin_id: "654", price: "68000000000", userLiquidity: 363150745 },
] };

const r1 = await guardian({ body: holderCamel });
check("a real holder is seen, with the field name the endpoint actually sends",
  r1.data.has_position === true, JSON.stringify(r1.data));
check("string bin ids still match the numeric active bin, so it reads in range",
  r1.data.in_range === true && r1.action.startsWith("HOLD: position in range"), r1.action);

// The old spelling, in case the endpoint ever sends it again.
const r2 = await guardian({ body: { bins: [{ bin_id: 653, price: "67900000000", user_liquidity: "500" }] } });
check("the older snake_case spelling is still read",
  r2.data.has_position === true && r2.data.in_range === true, JSON.stringify(r2.data));

// Held bins that do not include the active one: the alarm must still fire.
const r3 = await guardian({ body: { bins: [{ bin_id: 500, userLiquidity: 100 }, { bin_id: 501, userLiquidity: 100 }] } });
check("a position that really is out of range still raises the alarm",
  r3.data.has_position === true && r3.data.in_range === false && r3.action.startsWith("REBALANCE:"), r3.action);

// A wallet whose bins are all empty: nothing there.
const r4 = await guardian({ body: { bins: [{ bin_id: 653, userLiquidity: 0 }, { bin_id: 654, userLiquidity: "0" }] } });
check("bins with no liquidity are no position, not an out of range one",
  r4.action.startsWith("NO POSITION:") && r4.data.has_position === false && r4.data.in_range === null, r4.action);

// The endpoint's own "this wallet has no bins here" answer.
const r5 = await guardian({ status: 404, body: { detail: `Pool dlmm_1 not found or user ${WALLET} has no pool bins` } });
check("a 404 from the position endpoint is no position",
  r5.action.startsWith("NO POSITION:") && r5.data.has_position === false, r5.action);

// The exact live payload, numbers throughout with the meta object the endpoint
// sends, so "the shapes the endpoints actually return" is literally true.
const r6 = await guardian({ body: { bins: [
  { bin_id: 652, price: 67800000000, userLiquidity: 228056485 },
  { bin_id: 653, price: 67900000000, userLiquidity: 251243853 },
], meta: { dataSource: "node_map_entry" } } });
check("the exact live shape, numeric ids and all, reads as a position in range",
  r6.data.has_position === true && r6.data.in_range === true, JSON.stringify(r6.data));

// A rename of the id field, the way the liquidity field was renamed in April.
const r7 = await guardian({ body: { bins: [
  { binId: 652, userLiquidity: 228056485 },
  { binId: 653, userLiquidity: 251243853 },
] } });
check("bins we hold whose ids we cannot read are NOT reported as holding nothing",
  r7.data.has_position === true && r7.data.in_range === null && r7.action.startsWith("CHECK:"), r7.action);
check("and it says plainly that the ids could not be read",
  r7.action.includes("could not be read"), r7.action);

// Values that are not ids must not become real bins: bin 0 exists in this pool,
// and "0x28d" is the active bin.
const r8 = await guardian({ body: { bins: [
  { bin_id: null, userLiquidity: 100 },
  { bin_id: "", userLiquidity: 100 },
  { bin_id: "0x28d", userLiquidity: 100 },
] } });
check("null, empty and hex ids are refused rather than turned into bins 0 and 653",
  r8.data.user_bin_range === null && r8.data.in_range === null && r8.action.startsWith("CHECK:"), r8.action);

// A holder whose bins surround the active one but hold none of it.
const r9 = await guardian({ body: { bins: [
  { bin_id: 600, userLiquidity: 100 },
  { bin_id: 700, userLiquidity: 100 },
] } });
check("a gap at the active bin says so, rather than claiming a range that contains it",
  r9.action.includes("holds none of your liquidity") && r9.action.includes("600 to 700"), r9.action);

// A shape this skill does not recognise is a read that FAILED. Returning an
// empty array made it "this wallet holds nothing", which is a claim about
// somebody's money that nobody measured.
let threw = "";
try { await guardian({ body: { data: { bins: [{ bin_id: 653, userLiquidity: 100 }] } } }); }
catch (e) { threw = (e as Error).message; }
check("an unrecognised response shape is refused, not read as an empty wallet",
  threw.includes("does not recognise"), threw || "(it did not throw)");

// The liquidity field renamed, the way userLiquidity itself was renamed.
const r10 = await guardian({ body: { bins: [
  { bin_id: 652, liquidityShares: 100 },
  { bin_id: 653, liquidityShares: 5 },
] } });
check("bins whose liquidity figure cannot be read are not an empty wallet either",
  r10.action.startsWith("CHECK:") && r10.data.has_position === null && r10.data.in_range === null, r10.action);

// A liquidity value that is not a number at all.
const r11 = await guardian({ body: { bins: [{ bin_id: 653, userLiquidity: { amount: "100" } }] } });
check("a liquidity value that is not a number is unreadable, not zero",
  r11.action.startsWith("CHECK:"), r11.action);

// One bin, so the sentence has to say "bin" rather than "1 bins".
const r12 = await guardian({ body: { bins: [{ bin_id: 653, userLiquidity: 0 }] } });
check("one empty bin reads as one bin",
  r12.action.includes("1 bin for this wallet") && !r12.action.includes("1 bins"), r12.action);

// A 404 that does NOT say "no pool bins" is the route being gone, which is the
// same class of change as the April field rename. Reported as "you hold
// nothing" it would be a confident lie to a holder.
let gone = "";
try { await guardian({ status: 404, body: { detail: "Not Found" } }); }
catch (e) { gone = (e as Error).message; }
check("a 404 that does not say the wallet has no bins is refused, not read as empty",
  gone.includes("without saying this wallet has no bins"), gone || "(it did not throw)");

// Everything downstream keys off the active bin, and bin 0 is a real bin in
// this pool, so an unreadable id must not quietly become one.
let noActive = "";
try {
  await guardian({ body: { bins: [{ bin_id: 653, userLiquidity: 100 }] } }, { activeBinId: undefined });
} catch (e) { noActive = (e as Error).message; }
check("an unreadable active bin id is refused, not turned into bin 0",
  noActive.includes("readable active bin id"), noActive || "(it did not throw)");

// An empty liquidity string is unreadable, not zero: Number("") is 0.
const r13 = await guardian({ body: { bins: [{ bin_id: 653, userLiquidity: "" }] } });
check("an empty liquidity value is unreadable, not a wallet holding nothing",
  r13.action.startsWith("CHECK:"), r13.action);

// A pool quoted in a coin that is not a dollar: stSTX/STX (dlmm_10). The bin price is STX per stSTX, so the call
// site must hand the check STX's dollar price, or a healthy pool reads about 300 percent out of line (Fable's review
// of the stSTX pool, 17 September 2026). Figures are Bitflow's and the chain's, read that day.
{
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.includes("/positions/")) return json({ bins: [{ bin_id: 525, userLiquidity: 1000 }] });
    if (url.includes("/api/quotes/v1/pools")) {
      return json({ pools: [{ pool_id: "dlmm_10", pool_name: "stSTX-STX-LP", token_x: "X", token_y: "Y", bin_step: 1, active_bin: 525 }] });
    }
    if (url.includes("/api/quotes/v1/bins/")) return json({ active_bin_id: 525, bins: [{ bin_id: 525, price: "117677812" }] });
    if (url.includes("/api/app/v1/pools")) {
      return json({ data: [{ poolId: "dlmm_10", tvlUsd: 357921, volumeUsd1d: 12992, apr24h: 0.33,
        tokens: { tokenX: { contract: "X", priceUsd: 0.2934, decimals: 6 }, tokenY: { contract: "Y", priceUsd: 0.2493, decimals: 6 } } }] });
    }
    if (url.includes("/v2/fees/transfer")) return opts.fee === "down" ? json({}, 503) : json("fee" in opts ? opts.fee : 6);
    throw new Error(`unstubbed URL in test: ${url}`);
  }) as typeof fetch;
  try {
    const r = await runGuardian(WALLET, "dlmm_10");
    const d = r.data as Record<string, unknown>;
    check("a pool quoted in STX is priced in dollars through STX's price, not read as 300 percent out",
      typeof d.pool_price_usd === "number" && Math.abs((d.pool_price_usd as number) - 0.293371) < 0.0001
        && typeof d.slippage_pct === "number" && (d.slippage_pct as number) < 0.1 && d.slippage_ok === true,
      JSON.stringify({ pool_price_usd: d.pool_price_usd, slippage_pct: d.slippage_pct, slippage_ok: d.slippage_ok }));
  } finally {
    globalThis.fetch = original;
  }
}

// Every figure a gate needs, unread in every shape it can fail in, for a holder whose position really is out of range.
// Not one of them may advise a rebalance, pass its own gate, or be reported as a figure.
const outOfRange = { bins: [{ bin_id: 500, userLiquidity: 100 }, { bin_id: 501, userLiquidity: 100 }] };
const NOT_FIGURES: unknown[] = [undefined, null, 0, -1, "67900", {}];
const priceGate = (r: any) => r.data.slippage_ok === false && r.data.slippage_pct === null && r.data.pool_price_usd === null
  && r.data.market_price_usd === null && /could not be checked against the market/.test(r.action);
const cases: [string, Stub, (r: any) => boolean][] = [
  ...NOT_FIGURES.map((v): [string, Stub, (r: any) => boolean] => [`the base coin's price reads ${JSON.stringify(v)}`, { app: (p) => { p.tokens.tokenX.priceUsd = v; } }, priceGate]),
  ...NOT_FIGURES.map((v): [string, Stub, (r: any) => boolean] => [`the quote coin's price reads ${JSON.stringify(v)}`, { app: (p) => { p.tokens.tokenY.priceUsd = v; } }, priceGate]),
  ...[undefined, null, "0", "", "none"].map((v): [string, Stub, (r: any) => boolean] => [`the active bin's price reads ${JSON.stringify(v)}`, { binPrice: v }, priceGate]),
  ["the row has no coins at all", { app: (p) => { delete p.tokens; } }, priceGate],
  ["a coin's decimals are missing", { app: (p) => { delete p.tokens.tokenX.decimals; } }, priceGate],
  ...[undefined, null, "1722441", Number.NaN].map((v): [string, Stub, (r: any) => boolean] => [`the volume reads ${String(v)}`, { app: (p) => { p.volumeUsd1d = v; } },
    (r) => r.data.volume_ok === false && r.data.volume_24h_usd === null && /24h volume could not be read/.test(r.action) && !/\$0/.test(r.action)]),
  ["Bitflow's pool figures do not answer", { app: "down" },
    (r) => priceGate(r) && r.data.volume_24h_usd === null && r.data.liquidity_usd === null && r.data.apr_24h_pct === null && /did not answer/.test(r.action) && !/\$0|0\.00%/.test(r.action)],
  ["the pool is not among Bitflow's figures, as a paused pool is not", { app: "absent" },
    (r) => priceGate(r) && r.data.volume_24h_usd === null && /not in Bitflow's pool list/.test(r.action)],
  ...["down", null, 0, -3, "6", { transfer_fee_estimate: 6 }].map((v): [string, Stub, (r: any) => boolean] => [`the network fee reads ${JSON.stringify(v)}`, { fee: v },
    (r) => r.data.gas_ok === false && r.data.gas_estimated_stx === null && /network fee could not be read/.test(r.action)]),
];
for (const [name, opts, right] of cases) {
  const r = await guardian({ body: outOfRange }, opts);
  check(`out of range, and ${name}: no rebalance is advised, and the figure is said as unread`,
    r.action.startsWith("CHECK: position out of range") && r.data.can_rebalance === false && r.data.in_range === false && right(r),
    `${r.action} ${JSON.stringify(r.data)}`);
}

// In range, the same failures leave the range answer standing: it needs none of those figures.
const inRangeUnread = await guardian({ body: holderCamel }, { app: "down", fee: "down" });
check("in range with no pool figures still says in range, and says the yield was not read",
  inRangeUnread.action.startsWith("HOLD: position in range") && /not read/.test(inRangeUnread.action) && !/0\.00%/.test(inRangeUnread.action), inRangeUnread.action);

// A true zero is a figure: a pool that traded nothing is refused for its volume, not for an unread one.
const noTrades = await guardian({ body: outOfRange }, { app: (p) => { p.volumeUsd1d = 0; } });
check("a volume of zero that was read is said as $0, not as unread",
  noTrades.data.volume_24h_usd === 0 && noTrades.data.volume_ok === false && /24h volume \$0 </.test(noTrades.action) && !/could not be read/.test(noTrades.action), noTrades.action);

// The pool's fee is what the pool list says, or nothing: it used to read 30 whenever the field was missing.
const feeGiven = await guardian({ body: holderCamel }, { totalFeeBps: "5" });
const feeMissing = await guardian({ body: holderCamel }, { totalFeeBps: undefined });
check("the pool's fee is the one given, and null when none is",
  feeGiven.data.fee_bps === 5 && feeMissing.data.fee_bps === null, `${feeGiven.data.fee_bps} ${feeMissing.data.fee_bps}`);

// The four hour wait this skill never kept. It reported "cooldown_ok: true" on every run, a check that never ran.
check("no cooldown is claimed, in the data or the headline, whatever an old state file says",
  r3.action.startsWith("REBALANCE:") && Object.keys(r3.data).every((k) => !/cooldown|last_rebalance/.test(k)), JSON.stringify(r3.data));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
