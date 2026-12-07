/**
 * Every amount a person reads before signing is in the COIN's units, never the
 * chain's.
 *
 * Run it from a checkout that has the suite dependencies installed:
 *   bun run skills/stacks-alpha-engine/tests/amounts-in-words.test.ts
 * Exit code 0 means every case passed.
 *
 * ## Why this file exists
 *
 * On 24 September the owner staked 10 USDh through SmartX and the signing card's
 * headline read "Stake 1000000000 USDh into Hermetica sUSDh", above a line that
 * correctly said "You asked: 10 USDh". A hundred million times the amount, on the
 * screen where somebody decides whether to sign.
 *
 * The signed bytes were right and the money gate reads the arguments rather than
 * this text, so nothing moved that should not have. That is exactly why it
 * mattered: a wildly wrong figure on the signing screen teaches a person that the
 * screen is not worth reading, and the next wrong figure will be one that counts.
 *
 * Twelve strings across ten instructions had it. Two others had been fixed one at
 * a time, on 16 September and earlier, each with a comment explaining the defect,
 * while ten more sat untouched in the same file.
 *
 * ## Why every site gets its own case
 *
 * The first version of this file asserted ONE site and a regular expression it
 * called "the class". Review measured it by reverting each of the twelve sites in
 * turn: ten survived. The regex was worse than useless. `\b` sits between "." and
 * a digit, so `\b\d{8,}\s+USDh` matched "3.45401878 USDh", flagging CORRECT output
 * as the defect; it passed only because the sweep never fed it a full precision
 * amount. And its Granite case used a seven digit amount, below the regex's own
 * eight digit floor, so that case detected nothing at all.
 *
 * So there is no sweep here. Each of the twelve strings has an exact expected
 * sentence, driven through the real builder. A site cannot be reverted without a
 * named case failing.
 */
import {
  buildDeployInstructions,
  buildWithdrawInstructions,
  scoutGranite,
  zestLoanLeg,
} from "../stacks-alpha-engine.ts";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, detail: string) => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}\n        ${detail}`); }
};

const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";
const PRICES = { sbtc: 78000, stx: 0.5, usdcx: 1, usdh: 1, aeusdc: 1 };

/** USDh and sUSDh have 8 decimals; USDCx, aeUSDC and Granite's LP token have 6. */
const scout = (balances: Record<string, unknown>, positions: Record<string, unknown> = {}) =>
  ({ wallet: WALLET, balances, prices: PRICES, positions }) as never;
const bal = (human: number, atomic: string) => ({ amount: human, usd: 0, atomic });

/** Every description one build produced, in order. */
const said = (r: { instructions: Array<{ description?: string }> } | Array<{ description?: string }>) =>
  (Array.isArray(r) ? r : r.instructions).map(i => i.description ?? "");

/**
 * One site, asserted twice: the sentence it must say, and the atomic figure it
 * must NOT contain.
 *
 * The second half is what makes a revert impossible to miss. Asserting only the
 * expected text would also fail if somebody reworded the sentence, and a reader
 * could not tell a rewording from the defect coming back.
 */
const site = (name: string, all: string[], expected: string, atomic: string) => {
  const found = all.find(d => d.includes(expected));
  check(`${name}: says "${expected}"`, found !== undefined, JSON.stringify(all));
  check(`${name}: and never the atomic ${atomic}`,
    all.every(d => !d.includes(atomic)), JSON.stringify(all.filter(d => d.includes(atomic))));
};

console.log("\n== The exact card the owner signed on 24 September ==");
{
  // 10 USDh. USDh has 8 decimals, so the contract argument is 1,000,000,000.
  const b = buildDeployInstructions("hermetica" as never, 1_000_000_000, "usdh",
    scout({ usdh: bal(20, "2000000000") }));
  site("the Hermetica stake", said(b), "Stake 10 USDh into Hermetica sUSDh", "1000000000");
}

console.log("\n== The swap leg, and the deposit that follows it ==");
{
  // 5 USDCx (6 decimals) into Hermetica, which takes USDh, so a swap comes first.
  const b = buildDeployInstructions("hermetica" as never, 5_000_000, "usdcx",
    scout({ usdcx: bal(20, "20000000") }));
  const all = said(b);
  site("the swap's input", all, "Swap 5 USDCx", "5000000");
  // The minimum received is denominated in the OUTPUT token, and must be said in
  // the output token's decimals. USDh has 8, USDCx has 6, so reading the wrong
  // one here would be wrong by a factor of a hundred.
  site("the swap's minimum received", all, "to min 4.975 USDh", "497500000");
  site("the Hermetica step 2 stake", all, "Step 2: Stake about 5 USDh", "500000000");
}
{
  // The same shape into Granite, which takes aeUSDC.
  const b = buildDeployInstructions("granite" as never, 5_000_000, "usdcx",
    scout({ usdcx: bal(20, "20000000") }));
  const all = said(b);
  site("the swap into aeUSDC", all, "to min 4.975 aeUSDC", "4975000");
  site("the Granite step 2 deposit", all, "Step 2: Deposit about 5 aeUSDC", "5000000");
}

console.log("\n== The direct Granite deposit ==");
{
  // 50 aeUSDC at 6 decimals. Review's point: the first version of this case used
  // an amount whose atomic form was seven digits, so the eight digit regex could
  // not have caught a revert. An exact sentence has no such floor.
  const b = buildDeployInstructions("granite" as never, 50_000_000, "aeusdc",
    scout({ aeusdc: bal(100, "100000000") }));
  site("the Granite deposit", said(b), "Deposit 50 aeUSDC to Granite", "50000000");
}

console.log("\n== Coming back out ==");
{
  // The owner's real sUSDh holding after the stake, which uses all eight places.
  const b = buildWithdrawInstructions("hermetica" as never,
    scout({ susdh: bal(7.90256878, "790256878") }));
  site("the Hermetica unstake", said(b), "Unstake 7.90256878 sUSDh", "790256878");
}
{
  // Granite's LP token declares no decimals of its own: `get-decimals` in state-v1
  // is a contract-call straight through to token-aeusdc, read from the deployed
  // source on 24 September, so it is 6. The live proof transaction in the engine's
  // own comment redeemed u4936276, which is 4.936276 shares.
  const b = buildWithdrawInstructions("granite" as never, scout({}, { granite: { lp_shares: "4936276" } }));
  site("the Granite redeem", said(b), "Redeem 4.936276 LP shares", "4936276");
}

console.log("\n== The Zest loan legs, which carry TWO strings each ==");
{
  const borrow = zestLoanLeg("borrow", 1_000_000_000, "USDH");
  site("the Zest borrow instruction", [borrow.instruction.description ?? ""],
    "Borrow 10 USDh from Zest v2", "1000000000");
  site("the Zest borrow summary", [borrow.summary], "Borrow 10 USDh from Zest", "1000000000");

  const repay = zestLoanLeg("repay", 1_000_000_000, "USDH");
  site("the Zest repay instruction", [repay.instruction.description ?? ""],
    "Repay 10 USDh debt to Zest v2", "1000000000");
  site("the Zest repay summary", [repay.summary], "Repay 10 USDh to Zest", "1000000000");
}

console.log("\n== How the amount is written ==");
{
  // 3.45401878 USDh: the owner's real balance after the stake, chosen because it
  // uses all eight decimal places. A helper formatting with toFixed(2) would pass
  // every case above and quietly lose money's worth of precision here.
  const b = buildDeployInstructions("hermetica" as never, 345_401_878, "usdh",
    scout({ usdh: bal(20, "2000000000") }));
  check("every decimal place survives",
    said(b).some(d => d.includes("3.45401878 USDh")), JSON.stringify(said(b)));
}
{
  const b = buildDeployInstructions("hermetica" as never, 500_000_000, "usdh",
    scout({ usdh: bal(20, "2000000000") }));
  const stake = said(b).find(d => d.includes("Hermetica"));
  check("a whole amount does not grow a decimal point: 5 USDh, not 5.00000000",
    !!stake && stake.includes("5 USDh") && !stake.includes("5.0"), `description=${stake}`);
}
{
  // The smallest unit there is, which must not round away to nothing.
  const b = buildDeployInstructions("hermetica" as never, 1, "usdh",
    scout({ usdh: bal(20, "2000000000") }));
  const stake = said(b).find(d => d.includes("Hermetica"));
  check("one atomic unit reads as 0.00000001 USDh, never as 0",
    !!stake && stake.includes("0.00000001 USDh"), `description=${stake}`);
}

console.log("\n== The scan and the card must agree about the same holding ==");
{
  // Review's finding: the Granite SCAN said "4936276 shares" while the withdraw
  // card built for the identical position said "4.936276 LP shares". Two numbers
  // a million apart about one holding, and nothing told a person which was real.
  //
  // The raw count is still what the contract is given. `lp_shares` on the same
  // object carries it, and the redeem reads that; only the prose changed.
  // Driven through the real Granite read, answering with this many LP shares and no loan account.
  const shares = 4_936_276n;
  const read = async (_c: string, fn: string) => fn === "get-balance"
    ? { okay: true, result: "0x0701" + shares.toString(16).padStart(32, "0") }
    : fn === "get-user-position" ? { okay: true, result: "0x09" } : { okay: false };
  const { position } = await scoutGranite(WALLET, read);
  check("the scan's Granite line states LP shares in the token's own units",
    position.detail.includes("4.936276 LP shares"), `detail=${position.detail}`);
  check("and the raw count is still handed to the contract, unrounded",
    position.lp_shares === "4936276", `lp_shares=${position.lp_shares}`);

  // The two figures the two surfaces produce for one position, side by side.
  const card = buildWithdrawInstructions("granite" as never,
    scout({}, { granite: { lp_shares: shares.toString() } }));
  const cardSaid = said(card).find(d => d.includes("Redeem")) ?? "";
  check("the card and the scan would now print the same number",
    cardSaid.includes("4.936276"), `card=${cardSaid}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
