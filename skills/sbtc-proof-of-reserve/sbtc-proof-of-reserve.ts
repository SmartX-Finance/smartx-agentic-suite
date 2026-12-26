#!/usr/bin/env bun
/**
 * sBTC Proof of Reserve
 * Is every sBTC backed by bitcoin the signers hold? Read from the chain, checked, never assumed.
 *
 * The chain of reads:
 *   1. The sBTC registry's current signer set and threshold (Stacks mainnet, get-current-signer-data)
 *   2. The address they give: sBTC's own script-path taproot construction, checked first on sBTC's test key set
 *   3. The confirmed bitcoin at that address (mempool.space)
 *   4. sBTC in circulation (the sbtc-token contract's get-total-supply)
 *   5. reserve_ratio, hodlmm_signal and a 0 to 100 health score, or "could not verify" with the reason
 *
 * The sBTC price beside it is Bitflow's, used only when it agrees with CoinGecko's Bitcoin price within 3% and
 * CoinGecko's figure is under 180 seconds old (the same rule as the scout and the engine).
 *
 * Importable:
 *   import { runAudit } from "../sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts"
 *   const { hodlmm_signal, reserve_ratio } = await runAudit()
 *
 * CLI:
 *   bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts doctor
 *   bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts run
 *   bun run sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts run --threshold 90
 *
 * Mainnet only. Read-only. No transactions.
 */

import { createHash, createHmac } from "crypto";
import { Command }    from "commander";
import * as ecc       from "tiny-secp256k1";

// ── Mainnet API endpoints ───────────────────────────────────────────────────
const HIRO_API    = "https://api.mainnet.hiro.so";
const MEMPOOL_API = "https://mempool.space/api";
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = "bff-skills/sbtc-proof-of-reserve";

// ── Types ───────────────────────────────────────────────────────────────────
export type HodlmmSignal = "GREEN" | "YELLOW" | "RED" | "DATA_UNAVAILABLE";

export interface ReserveBreakdown {
  /** Bitflow's sBTC price against CoinGecko's Bitcoin price, in percent. Null when the two did not agree or were not read. */
  price_deviation_pct:  number | null;
  reserve_ratio:        number;   // btc_reserve / sbtc_circulating (1.0 or more is fully backed)
  /** low, medium or high, from mempool.space's fastest fee; null when it was not read. */
  mempool_congestion:   string | null;
  fee_sat_vb:           number | null;
  stacks_block_height:  number | null;
  btc_block_height:     number | null;
  sbtc_circulating:     number;   // sBTC in circulation, from the token contract
  btc_reserve:          number;   // confirmed BTC at the signers' address
  signer_address:       string;   // the signers' address, derived from the registry's signer set
  /** True only when the reserve is known to have reached the address and over half of it has left: gone, or moved where this check does not look. */
  reserve_left_address: boolean;
  /** CoinGecko's Bitcoin price, when it agreed with Bitflow's sBTC price. */
  btc_price_usd:        number | null;
  /** Bitflow's sBTC price, when it agreed with CoinGecko's Bitcoin price. */
  sbtc_price_usd:       number | null;
  /** What the peg figure compares, or "none" and why there is no figure. */
  peg_source:           string;
}

export interface AuditResult {
  status:         "ok" | "warning" | "critical" | "error";
  /** 0 to 100 on a verified reading; null when the reserve could not be verified. */
  score:          number | null;
  risk_level:     "low" | "medium" | "high" | "unknown";
  hodlmm_signal:  HodlmmSignal;
  reserve_ratio:  number | null;                   // btc_reserve / sbtc_circulating, verified readings only
  breakdown:      ReserveBreakdown | null;
  recommendation: string;
  alert:          boolean;
  error?:         string;
}

/** The sBTC peg: Bitflow's sBTC price against CoinGecko's Bitcoin price, only when the two agree. */
export type PegReading =
  | { sbtc_usd: number; btc_usd: number; deviation_pct: number; why: null }
  | { sbtc_usd: null; btc_usd: null; deviation_pct: null; why: string };

export type Fees = { fastestFee: number; congestion: "low" | "medium" | "high" };
export type Heights = { stacks: number; btc: number };

// ── Dollar prices: two live sources that agree ─────────────────────────────────
//
// stacks-alpha-engine, zbg-yield-scout and sbtc-proof-of-reserve keep this block word for word (skills are installed
// one directory at a time); tests check that the copies match and run them on the same answers.

/**
 * A dollar price is used only when two live sources agree on it: Bitflow's app pool list and CoinGecko. They must be
 * less than this many percent apart, measured against the lower figure. Read 7 December 2026: the live coins sat
 * 0.02% to 0.8% apart, while a frozen feed sat 57% above the market and Bitflow's ZEST was 101% from CoinGecko's.
 *
 * What the check proves differs by coin. For sBTC (checked against Bitcoin) and STX the two sources are independent.
 * For USDCx, USDh, stSTX and LEO, CoinGecko takes its figure from Bitflow's own markets, so there the check catches a
 * frozen or broken feed, not a wrong Bitflow market.
 */
export const PRICE_AGREEMENT_PCT = 3;

/** The oldest CoinGecko's figure may be, by its own publish time, and still count as live. */
export const PRICE_MAX_AGE_S = 180;

/** How far ahead of this clock CoinGecko's publish time may be: clocks drift by seconds, never by minutes. */
export const PRICE_CLOCK_ALLOWANCE_S = 10;

const PRICE_TIMEOUT_MS = 10_000;
const BITFLOW_POOLS_URL = "https://bff.bitflowapis.finance/api/app/v1/pools";
const COINGECKO_PRICE_URL = "https://api.coingecko.com/api/v3/simple/price";

/**
 * Each coin's two sources: the contract Bitflow's pool list names it by, and its CoinGecko id. sBTC is checked against
 * Bitcoin's own price, so an sBTC that strays from Bitcoin by the margin above has no price rather than a wrong one;
 * STX is the chain's own coin; every other id was checked on 7 December 2026 against the Stacks contract CoinGecko
 * lists for it. aeUSDC is in no Bitflow pool, so it has one source and never a price. sUSDh is valued from USDh's
 * price and Hermetica's own rate.
 */
export const PRICE_SOURCES = {
  sbtc: { name: "sBTC", bitflow: "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token", coingecko: "bitcoin" },
  stx: { name: "STX", bitflow: "SM1793C4R5PZ4NS4VQ4WMP7SKKYVH8JZEWSZ9HCCR.token-stx-v-1-2", coingecko: "blockstack" },
  usdcx: { name: "USDCx", bitflow: "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx", coingecko: "usdcx-stacks" },
  usdh: { name: "USDh", bitflow: "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG.usdh-token-v1", coingecko: "hermetica-usdh" },
  ststx: { name: "stSTX", bitflow: "SP4SZE494VC2YC5JYG7AYFQ44F5Q4PYV7DVMDPBG.ststx-token", coingecko: "stacking-dao" },
  zest: { name: "ZEST", bitflow: "SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7.zest-token", coingecko: "zest-protocol" },
  leo: { name: "LEO", bitflow: "SP1AY6K3PQV5MRT6R4S671NWW2FRVPKM0BR162CT6.leo-token", coingecko: "leopold" },
} as const;
export type PricedCoin = keyof typeof PRICE_SOURCES;

/** Every coin's checked price or null, why each null one has none, and a source name for each coin priced. */
export type CheckedPrices = {
  usd: Record<PricedCoin, number | null>;
  unread: Partial<Record<PricedCoin, string>>;
  sources: string[];
};

/** One answer as it came back: its JSON body, or why there is none. */
export type PriceAnswer = { body: unknown } | { failed: string };

const positiveFinite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * Bitflow's pool list as contract to dollar price. A contract that any pool lists without a positive finite price,
 * or that two pools list at different prices, is left out: a source that disagrees with itself is not one.
 */
export function bitflowPrices(body: unknown): Map<string, number> {
  const out = new Map<string, number>();
  const bad = new Set<string>();
  const data = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).data : undefined;
  if (!Array.isArray(data)) return out;
  for (const pool of data) {
    const tokens = pool && typeof pool === "object" ? (pool as Record<string, unknown>).tokens : undefined;
    if (!tokens || typeof tokens !== "object") continue;
    for (const side of ["tokenX", "tokenY"]) {
      const t = (tokens as Record<string, unknown>)[side];
      const contract = t && typeof t === "object" ? (t as Record<string, unknown>).contract : undefined;
      if (typeof contract !== "string") continue;
      const price = (t as Record<string, unknown>).priceUsd;
      if (!positiveFinite(price) || (out.has(contract) && out.get(contract) !== price)) bad.add(contract);
      else out.set(contract, price);
    }
  }
  for (const c of bad) out.delete(c);
  return out;
}

/** CoinGecko's answer as id to dollar price and publish time in unix seconds. An entry missing either is left out. */
export function coingeckoPrices(body: unknown): Map<string, { usd: number; at: number }> {
  const out = new Map<string, { usd: number; at: number }>();
  if (!body || typeof body !== "object" || Array.isArray(body)) return out;
  for (const [id, entry] of Object.entries(body as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { usd, last_updated_at: at } = entry as Record<string, unknown>;
    if (positiveFinite(usd) && positiveFinite(at)) out.set(id, { usd, at });
  }
  return out;
}

/**
 * One coin's price from its two figures: CoinGecko's, when both were read, CoinGecko's is at most PRICE_MAX_AGE_S
 * old and at most PRICE_CLOCK_ALLOWANCE_S ahead of this clock, and the two are less than PRICE_AGREEMENT_PCT apart.
 * Otherwise null, with the reason in words. Each test is written so that a NaN anywhere refuses.
 */
export function agreedPrice(
  bitflow: number | undefined, coingecko: { usd: number; at: number } | undefined, nowS: number,
): { usd: number; why: null } | { usd: null; why: string } {
  if (!positiveFinite(bitflow)) return { usd: null, why: "Bitflow's pool list gave no price for it" };
  if (!coingecko || !positiveFinite(coingecko.usd) || !positiveFinite(coingecko.at)) return { usd: null, why: "CoinGecko gave no price for it" };
  const age = nowS - coingecko.at;
  if (!(age >= -PRICE_CLOCK_ALLOWANCE_S && age <= PRICE_MAX_AGE_S)) {
    return { usd: null, why: `CoinGecko's price was published ${Number.isFinite(age) ? Math.round(Math.abs(age)) : "an unknown number of"} seconds ${age < 0 ? "ahead of this clock" : "ago"}, more than ${age < 0 ? PRICE_CLOCK_ALLOWANCE_S : PRICE_MAX_AGE_S}` };
  }
  const apart = Math.abs(bitflow - coingecko.usd) / Math.min(bitflow, coingecko.usd) * 100;
  if (!(apart < PRICE_AGREEMENT_PCT)) {
    return { usd: null, why: `Bitflow ($${bitflow}) and CoinGecko ($${coingecko.usd}) are ${apart.toFixed(1)}% apart, not under ${PRICE_AGREEMENT_PCT}%` };
  }
  return { usd: coingecko.usd, why: null };
}

/** Every coin's price from the two answers. A failed answer leaves every coin null, with the reason it gave. */
export function checkedPrices(bitflow: PriceAnswer, coingecko: PriceAnswer, nowS: number): CheckedPrices {
  const b = "body" in bitflow ? bitflowPrices(bitflow.body) : new Map<string, number>();
  const g = "body" in coingecko ? coingeckoPrices(coingecko.body) : new Map<string, { usd: number; at: number }>();
  const usd = {} as Record<PricedCoin, number | null>;
  const unread: Partial<Record<PricedCoin, string>> = {};
  const sources: string[] = [];
  for (const coin of Object.keys(PRICE_SOURCES) as PricedCoin[]) {
    const src = PRICE_SOURCES[coin];
    const p = "failed" in bitflow ? { usd: null, why: `Bitflow's pool list did not answer (${bitflow.failed})` }
      : "failed" in coingecko ? { usd: null, why: `CoinGecko did not answer (${coingecko.failed})` }
      : agreedPrice(b.get(src.bitflow), g.get(src.coingecko), nowS);
    usd[coin] = p.usd;
    if (p.usd === null) unread[coin] = p.why ?? "no price";
    else sources.push(`checked-price-${coin}`);
  }
  return { usd, unread, sources };
}

/** One answer's JSON body, or why there is none. Never retried: a throttled answer is a failed read, said as one. */
async function priceAnswer(url: string, fetcher: typeof fetch): Promise<PriceAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PRICE_TIMEOUT_MS);
  try {
    const res = await fetcher(url, { signal: controller.signal, headers: { Accept: "application/json", "User-Agent": "bff-skills" } });
    if (res.status === 429) return { failed: "throttled, HTTP 429" };
    if (!res.ok) return { failed: `HTTP ${res.status}` };
    try {
      return { body: await res.json() };
    } catch {
      return { failed: "the answer was not JSON" };
    }
  } catch (e) {
    return { failed: e instanceof Error && e.name === "AbortError" ? "timed out" : "the request failed" };
  } finally {
    clearTimeout(timer);
  }
}

/** Both sources, each asked once for this run, and every coin's checked price. `fetcher` is passed in only by tests. */
export async function readCheckedPrices(fetcher: typeof fetch = fetch): Promise<CheckedPrices> {
  const ids = Object.values(PRICE_SOURCES).map((s) => s.coingecko).join(",");
  const [bitflow, coingecko] = await Promise.all([
    priceAnswer(BITFLOW_POOLS_URL, fetcher),
    priceAnswer(`${COINGECKO_PRICE_URL}?ids=${ids}&vs_currencies=usd&include_last_updated_at=true`, fetcher),
  ]);
  return checkedPrices(bitflow, coingecko, Date.now() / 1000);
}
// End of the shared dollar price block.

// ── sBTC reserve: the signers' Bitcoin address, its balance, and the supply it backs ───────────────
//
// sbtc-proof-of-reserve, stacks-alpha-engine and hodlmm-rebalance-arbiter keep this block word for word (skills are
// installed one directory at a time), and a test checks that the three copies match.
//
// Where the reserve is. Since sBTC signer release 1.4.0 (Bitcoin block 972,295, October 2026) the signers hold the
// reserve at a taproot address that can only be spent through a script: the registry's current signer keys, each
// moved along a fixed public derivation, in an "m of n" check, under an internal key nobody can sign for. The
// registry's aggregate key still names the older single-key address, which the signers emptied on 20 October 2026,
// so it is never read here. The construction is sBTC's own (signer_keys.rs in the sBTC repository).

/** sBTC's registry and token contracts on Stacks mainnet. */
export const RESERVE_REGISTRY = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-registry";
export const RESERVE_TOKEN = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";

/** The contract that changes the registry's signers, and its one function that does. */
export const RESERVE_SIGNERS = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-bootstrap-signers";
const RESERVE_SIGNERS_CHANGE = "rotate-keys-wrapper";

/** Bitcoin held over sBTC in circulation: GREEN at or above this. */
export const RESERVE_GREEN = 0.999;

/** YELLOW at or above this and below GREEN. Below it, a verified reading is RED. */
export const RESERVE_YELLOW = 0.995;

/**
 * Below this share of the supply the balance alone says nothing. When the signers move to a new set, the registry
 * names the new address before their sweep reaches it (four Bitcoin blocks before, on 16 December 2026), so for a while
 * it holds little or nothing; and anyone can send dust to an address. Neither says sBTC is unbacked.
 *
 * So a reading under it is verified only when the reserve is known to have reached the address: it has received at
 * least this share in all, and its signers have been in charge once only. Then it is not an address still being filled:
 * what it held has left it. The total it received only ever grows, so no later payment hides that. A set that comes back
 * finds its old address emptied by its own last sweep, so for one its total proves nothing.
 * Without that proof the reading is "could not verify", never RED.
 */
export const RESERVE_ROTATION_FLOOR = 0.5;

/**
 * A missing reserve with at least this share of the supply still at the address is said as that: the one time the
 * signers moved the reserve to a kind of address this check did not know, on 20 October 2026, they emptied the old
 * one, so a part left behind fits a move less well. Under it, what is there may be small payments sent since. It
 * changes what is said, never the verdict or the advice: a part left behind is still no proof of a loss.
 */
export const RESERVE_PART_LEFT = 0.01;

/**
 * Bitcoin blocks for which a payout from the signers' address still counts as a withdrawal settling. sBTC burns a
 * withdrawal's sBTC only after its bitcoin is paid out and confirmed, so for a while the supply still counts sBTC whose
 * bitcoin has left. Over all 5,740 withdrawals accepted from March 2025 to 7 December 2026 the burn came at most 19
 * blocks after the payout (99.9% within 11), apart from one 0.000143 BTC payout at 243. A gap the payouts in this
 * window do not cover is a real one, and a payout older than the window no longer counts, so a drain that leaves the
 * address under YELLOW reads RED at most this many blocks after it confirms, unless other payouts in the window
 * cover it, the window holds too many transactions to count (RESERVE_HISTORY_PAGES) or Stacks stops (below).
 */
export const RESERVE_SETTLING_BLOCKS = 24;

/**
 * The burn happens on Stacks, so while Stacks makes no blocks no withdrawal can finish, however many Bitcoin blocks
 * pass. More Bitcoin blocks in a row than this with no Stacks block reported for them do not count towards the window,
 * during the stall or after it: the window reaches back that much further. Bitcoin blocks that start no Stacks block
 * are ordinary: over blocks 981,199 to 981,665 (December 2026) 36% did not, never more than 3 in a row.
 */
export const RESERVE_STALL_BLOCKS = 6;

/**
 * Pages of the address's confirmed history read at most, 25 transactions each. Anyone can send the address small
 * payments, so a window that needs more is no failed read: the gap was read, and only what explains it was not, so it
 * is YELLOW. Payments can hold a loss at YELLOW that way, never hide it.
 */
const RESERVE_HISTORY_PAGES = 8;

/**
 * Hiro's list of transactions to RESERVE_SIGNERS: how many a page holds, and pages read at most. All of them are needed
 * to know that a set was in charge once only: 11 in the two years to December 2026.
 */
export const RESERVE_CHANGES_PAGE = 50;
export const RESERVE_CHANGES_PAGES = 4;

/** The internal key of the signers' address: the point sBTC fixes for this script version, which nobody can sign for. */
export const SIGNERS_INTERNAL_KEY = "4a30b2e461b280c0b13a03799096ab1256589153fc4b9c8cead16dc0b6420697";

/** Hashed with each signer key to give the chain code of its public derivation, m/0/0. */
const SIGNER_CHAIN_CODE_DOMAIN = "sbtc/signer/chain-code/v1";

/** All the bitcoin there will ever be, in satoshis: a balance above it is not a reading. */
const RESERVE_MAX_SATS = 2_100_000_000_000_000;

/** sBTC's own 2 of 3 test key set and the address sBTC gives for it, derived before any balance is read. */
export const RESERVE_SELF_TEST = {
  keys: [
    "035249137286c077ccee65ecc43e724b9b9e5a588e3d7f51e3b62f9624c2a49e46",
    "031a4d9f4903da97498945a4e01a5023a1d53bc96ad670bfe03adf8a06c52e6380",
    "02007311430123d4cad97f4f7e86e023b28143130a18099ecf094d36fef0f6135c",
  ],
  threshold: 2,
  address: "bc1pgn2zch7uryvp3egwcev36ggr79lvyacurg82thqah9w22mwnw76suyrzc8",
} as const;

/** One answer as it came back: its JSON body, or why there is none. */
export type ReserveAnswer = { body: unknown } | { failed: string };

/** The reads the reserve needs. Each skill passes its own; tests pass recorded answers. */
export type ReserveIo = {
  /** A read-only call with no arguments, answered as Hiro answers it: `{ okay, result }`. */
  callRead(contractId: string, fn: string): Promise<ReserveAnswer>;
  /** mempool.space's answer for one address. */
  addressInfo(address: string): Promise<ReserveAnswer>;
  /** mempool.space's chain tip height. */
  tipHeight(): Promise<ReserveAnswer>;
  /** mempool.space's confirmed transactions for one address, newest first, from after the txid named. */
  addressTxs(address: string, afterTxid: string | null): Promise<ReserveAnswer>;
  /** Hiro's newest 30 Bitcoin blocks that Stacks made blocks in, newest first. */
  stacksBurnBlocks(): Promise<ReserveAnswer>;
  /** A page of RESERVE_CHANGES_PAGE of Hiro's transactions to RESERVE_SIGNERS, newest first, from after the `skip` newest. */
  signerChanges(skip: number): Promise<ReserveAnswer>;
};

/** The registry's current signers: their 33-byte keys as hex, in its order, and how many must sign. */
export type SignerSet = { keys: string[]; threshold: number };

/**
 * The Bitcoin blocks a payout still counts in: from this height to the tip, `blocks` of them. `stalled` counts those in
 * runs of more than RESERVE_STALL_BLOCKS with no Stacks block, so the blocks with none are at least that many.
 */
export type SettlingWindow = { from: number; blocks: number; stalled: number };

/**
 * What the address paid to anywhere else in the window, in satoshis. `cut` is null when the window was read whole; when
 * it holds more transactions than this reads, it is how many were read, and `paid` is what those paid out.
 */
export type ReserveHistory = { window: SettlingWindow; paid: number; cut: number | null };

/** One successful change of sBTC's signers: the set it put in place, and the Bitcoin block it was mined in. */
export type SignerChange = { set: SignerSet; height: number };

/**
 * A verified reading with its figures, or the reason there is none. Never a figure from a read that failed.
 * `paid_out_btc` is what the address paid to anywhere else in `window`, read only when its balance alone is under
 * GREEN (null otherwise); `settling` is true when those payouts cover the gap. `since_block` is set only on a reading
 * under RESERVE_ROTATION_FLOOR, where the reserve is known to have reached the address and left it: the Bitcoin block
 * its signers took over at. `cut` is the history's: not null when the payouts could not all be counted.
 * `needs_update` is set on the one reason that reading again cannot cure: a list longer than this check reads.
 */
export type ReserveReading =
  | {
    verified: true; signal: "GREEN" | "YELLOW" | "RED"; ratio: number; btc_reserve: number; sbtc_circulating: number;
    signer_address: string; paid_out_btc: number | null; settling: boolean; window: SettlingWindow | null;
    since_block: number | null; cut: number | null;
  }
  | { verified: false; why: string; needs_update?: true; btc_reserve: null; sbtc_circulating: number | null; signer_address: string | null };

type ReserveClarity =
  | { type: "uint"; value: bigint }
  | { type: "buff"; hex: string }
  | { type: "ok" | "err"; value: ReserveClarity }
  | { type: "list"; items: ReserveClarity[] }
  | { type: "tuple"; fields: Map<string, ReserveClarity> }
  | { type: "other" };

/** One serialized Clarity value, read strictly: an unknown type, or bytes cut short, throws. */
function reserveClarity(b: Buffer, start: number, depth: number): { value: ReserveClarity; end: number } {
  let at = start;
  const need = (n: number) => { if (at + n > b.length) throw new Error("cut short"); };
  if (depth > 8) throw new Error("nested too deep");
  need(1);
  const tag = b[at++];
  if (tag === 0x00 || tag === 0x01) {
    need(16);
    const value = BigInt("0x" + b.subarray(at, at + 16).toString("hex"));
    return { value: tag === 0x01 ? { type: "uint", value } : { type: "other" }, end: at + 16 };
  }
  if (tag === 0x02 || tag === 0x0d || tag === 0x0e) {
    need(4);
    const n = b.readUInt32BE(at);
    need(4 + n);
    return { value: tag === 0x02 ? { type: "buff", hex: b.subarray(at + 4, at + 4 + n).toString("hex") } : { type: "other" }, end: at + 4 + n };
  }
  if (tag === 0x03 || tag === 0x04 || tag === 0x09) return { value: { type: "other" }, end: at };
  if (tag === 0x05) {
    need(21);
    return { value: { type: "other" }, end: at + 21 };
  }
  if (tag === 0x06) {
    need(22);
    need(22 + b[at + 21]);
    return { value: { type: "other" }, end: at + 22 + b[at + 21] };
  }
  if (tag === 0x07 || tag === 0x08 || tag === 0x0a) {
    const inner = reserveClarity(b, at, depth + 1);
    return { value: tag === 0x0a ? { type: "other" } : { type: tag === 0x07 ? "ok" : "err", value: inner.value }, end: inner.end };
  }
  if (tag === 0x0b || tag === 0x0c) {
    need(4);
    const n = b.readUInt32BE(at);
    at += 4;
    const items: ReserveClarity[] = [];
    const fields = new Map<string, ReserveClarity>();
    for (let i = 0; i < n; i++) {
      let name = "";
      if (tag === 0x0c) {
        need(1);
        need(1 + b[at]);
        name = b.subarray(at + 1, at + 1 + b[at]).toString("latin1");
        at += 1 + b[at];
        if (fields.has(name)) throw new Error(`the field ${name} twice`);
      }
      const r = reserveClarity(b, at, depth + 1);
      if (tag === 0x0c) fields.set(name, r.value);
      else items.push(r.value);
      at = r.end;
    }
    return { value: tag === 0x0b ? { type: "list", items } : { type: "tuple", fields }, end: at };
  }
  throw new Error(`a Clarity type 0x${tag.toString(16)} this does not read`);
}

/** A read-only call's value, or why there is none. The result must be exactly one value, with nothing after it. */
function reserveCallResult(answer: ReserveAnswer, who: string): { value: ReserveClarity } | { why: string } {
  if ("failed" in answer) return { why: `${who} did not answer (${answer.failed})` };
  const body = answer.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return { why: `${who} gave no result` };
  const { okay, result } = body as Record<string, unknown>;
  if (okay !== true) return { why: `${who} refused the call` };
  if (typeof result !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(result)) return { why: `${who} gave a result that is not hex` };
  const bytes = Buffer.from(result.slice(2), "hex");
  try {
    const read = reserveClarity(bytes, 0, 0);
    if (read.end !== bytes.length) return { why: `${who} gave a result with bytes after its value` };
    return { value: read.value };
  } catch (e) {
    return { why: `${who} gave a result that could not be read (${e instanceof Error ? e.message : String(e)})` };
  }
}

/** sBTC in circulation from the token's get-total-supply: an (ok uint) above zero, in sBTC. Anything else is a reason. */
export function parseSupply(answer: ReserveAnswer): { sbtc: number } | { why: string } {
  const read = reserveCallResult(answer, "sBTC's token contract");
  if ("why" in read) return read;
  const v = read.value;
  if (v.type !== "ok") return { why: "sBTC's token contract gave a supply that is not (ok uint)" };
  const units = v.value;
  if (units.type !== "uint") return { why: "sBTC's token contract gave a supply that is not (ok uint)" };
  if (units.value <= 0n) return { why: "sBTC's token contract gave a supply of zero" };
  if (units.value > BigInt(Number.MAX_SAFE_INTEGER)) return { why: "sBTC's token contract gave a supply too large to read exactly" };
  return { sbtc: Number(units.value) / 1e8 };
}

/**
 * The registry's current signer set from get-current-signer-data: 1 to 16 distinct valid public keys and a
 * threshold between 1 and their number, as sBTC itself requires. The aggregate key in the same answer is not used.
 */
export function parseSignerSet(answer: ReserveAnswer): SignerSet | { why: string } {
  const read = reserveCallResult(answer, "sBTC's registry");
  if ("why" in read) return read;
  if (read.value.type !== "tuple") return { why: "sBTC's registry gave signer data that is not a tuple" };
  const set = read.value.fields.get("current-signer-set");
  const threshold = read.value.fields.get("current-signature-threshold");
  if (!set || set.type !== "list") return { why: "sBTC's registry gave no signer set" };
  if (!threshold || threshold.type !== "uint") return { why: "sBTC's registry gave no signature threshold" };
  const keys: string[] = [];
  for (const item of set.items) {
    if (item.type !== "buff" || !/^0[23][0-9a-f]{64}$/.test(item.hex) || !ecc.isPoint(Buffer.from(item.hex, "hex"))) {
      return { why: "sBTC's registry lists a signer key that is not a valid public key" };
    }
    if (keys.includes(item.hex)) return { why: "sBTC's registry lists a signer key twice" };
    keys.push(item.hex);
  }
  if (keys.length < 1 || keys.length > 16) return { why: `sBTC's registry lists ${keys.length} signers, where sBTC allows 1 to 16` };
  if (threshold.value < 1n || threshold.value > BigInt(keys.length)) {
    return { why: `sBTC's registry gives a threshold of ${threshold.value} for ${keys.length} signers` };
  }
  return { keys, threshold: Number(threshold.value) };
}

/**
 * The confirmed balance of the signers' address from mempool.space, in satoshis, all it has ever received, and in how
 * many transactions. The answer must be for that address, and its confirmed totals whole numbers that add up to a
 * balance bitcoin can have.
 */
export function parseAddressBalance(answer: ReserveAnswer, address: string): { sats: number; received: number; count: number } | { why: string } {
  if ("failed" in answer) return { why: `mempool.space did not answer for the signers' address ${address} (${answer.failed})` };
  const body = answer.body;
  if (!body || typeof body !== "object" || Array.isArray(body) || (body as Record<string, unknown>).address !== address) {
    return { why: `mempool.space's answer was not for the signers' address ${address}` };
  }
  const stats = (body as Record<string, unknown>).chain_stats;
  const { funded_txo_sum: funded, spent_txo_sum: spent, tx_count: count } = stats && typeof stats === "object" ? stats as Record<string, unknown> : {} as Record<string, unknown>;
  if (typeof funded !== "number" || typeof spent !== "number" || !Number.isInteger(funded) || !Number.isInteger(spent)
    || !(spent >= 0) || !(funded >= spent) || !(funded - spent <= RESERVE_MAX_SATS)) {
    return { why: `mempool.space gave confirmed totals for the signers' address ${address} that do not add up` };
  }
  // Asked about only below GREEN, where a sum was received: at least one transaction, when it does not say how many.
  return { sats: funded - spent, received: funded, count: Number.isSafeInteger(count) ? count as number : 1 };
}

/** mempool.space's chain tip: a whole block height above zero. */
export function parseTipHeight(answer: ReserveAnswer): { height: number } | { why: string } {
  if ("failed" in answer) return { why: `mempool.space did not give its chain tip (${answer.failed})` };
  const h = answer.body;
  if (typeof h !== "number" || !Number.isSafeInteger(h) || h <= 0) return { why: "mempool.space gave a chain tip that is not a block height" };
  return { height: h };
}

/** The Bitcoin blocks Stacks made blocks in, from Hiro: whole heights, each below the one before it. */
export function parseStacksBurnBlocks(answer: ReserveAnswer): { heights: number[] } | { why: string } {
  if ("failed" in answer) return { why: `Hiro did not say which Bitcoin blocks Stacks kept up with (${answer.failed})` };
  const results = answer.body && typeof answer.body === "object" ? (answer.body as Record<string, unknown>).results : undefined;
  const bad = { why: "Hiro gave a list of Bitcoin blocks that does not check" };
  if (!Array.isArray(results)) return bad;
  const heights: number[] = [];
  for (const row of results) {
    const h = row && typeof row === "object" ? (row as Record<string, unknown>).burn_block_height : undefined;
    if (!Number.isSafeInteger(h) || (h as number) <= 0 || (heights.length > 0 && (h as number) >= heights[heights.length - 1])) return bad;
    heights.push(h as number);
  }
  return { heights };
}

/**
 * The window a payout still counts in: the last RESERVE_SETTLING_BLOCKS Bitcoin blocks, leaving out every run of more
 * than RESERVE_STALL_BLOCKS with no Stacks block. `heights` are the blocks Stacks made blocks in, newest first; null
 * when they do not reach back far enough to tell.
 */
export function settlingWindow(tip: number, heights: number[]): SettlingWindow | null {
  let above = tip + 1;
  let left = RESERVE_SETTLING_BLOCKS;
  let stalled = 0;
  for (const h of heights) {
    // Hiro can be a block ahead of mempool.space.
    if (h >= above) continue;
    const empty = above - h - 1;
    const counts = empty > RESERVE_STALL_BLOCKS ? 1 : empty + 1;
    if (counts === 1) stalled += empty;
    if (left <= counts) {
      const from = counts === 1 ? h : above - left;
      return { from, blocks: tip - from + 1, stalled };
    }
    left -= counts;
    above = h;
  }
  return null;
}

/** One signer set as text: two sets are the same when they give the same address, whatever order their keys are in. */
const signerSetKey = (set: SignerSet) => `${set.threshold} of ${[...set.keys].sort().join()}`;

/**
 * One page of Hiro's transactions to RESERVE_SIGNERS, `skip` newer ones left out: the successful signer changes in it,
 * newest first, and how many transactions there are in all. A page shorter than its own total says it should be is not
 * read: a change it left out could be the one that matters.
 */
export function parseSignerChanges(answer: ReserveAnswer, skip: number): { changes: SignerChange[]; total: number } | { why: string } {
  // Said without the failure's own words: this stands at the end of a longer sentence about the balance.
  if ("failed" in answer) return { why: "Hiro did not say when sBTC's signers last changed" };
  const bad = { why: "Hiro gave a list of sBTC signer changes that does not check" };
  const { results, total } = answer.body && typeof answer.body === "object" ? answer.body as Record<string, unknown> : {} as Record<string, unknown>;
  if (!Array.isArray(results) || !Number.isSafeInteger(total)
    || results.length !== Math.min(RESERVE_CHANGES_PAGE, (total as number) - skip)) return bad;
  const changes: SignerChange[] = [];
  for (const row of results) {
    const tx = row && typeof row === "object" ? (row as Record<string, unknown>).tx : undefined;
    if (!tx || typeof tx !== "object") return bad;
    const { tx_status, canonical, burn_block_height: height, contract_call: call } = tx as Record<string, unknown>;
    const { contract_id, function_name, function_args: args } = call && typeof call === "object" ? call as Record<string, unknown> : {} as Record<string, unknown>;
    if (contract_id !== RESERVE_SIGNERS || function_name !== RESERVE_SIGNERS_CHANGE || tx_status !== "success" || canonical !== true) continue;
    if (!Number.isSafeInteger(height) || (height as number) <= 0 || !Array.isArray(args)) return bad;
    // Its arguments, in order: the new signer keys, the aggregate key, how many must sign.
    const value = (i: number) => reserveCallResult({ body: { okay: true, result: (args[i] as { hex?: unknown } | undefined)?.hex } }, "Hiro");
    const keys = value(0);
    const threshold = value(2);
    if ("why" in keys || "why" in threshold || keys.value.type !== "list" || threshold.value.type !== "uint") return bad;
    changes.push({
      set: { keys: keys.value.items.map((k) => (k.type === "buff" ? k.hex : "")), threshold: Number(threshold.value.value) },
      height: height as number,
    });
  }
  return { changes, total: total as number };
}

/**
 * How the current signers came to be in charge, from every successful change, newest first: the Bitcoin block they took
 * over at (the first of the newest changes in a row that put this same set in place), whether they had been in charge
 * before that, and the set they took over from. The newest change must be this set, or the two answers are not about
 * the same signers.
 */
export function signersTookOver(
  changes: SignerChange[], set: SignerSet,
): { since: number; returned: boolean; before: SignerSet | null } | { why: string } {
  if (changes.some((c, i) => i > 0 && c.height > changes[i - 1].height)) return { why: "Hiro gave a list of sBTC signer changes that does not check" };
  const mine = changes.map((c) => signerSetKey(c.set) === signerSetKey(set));
  const older = mine.indexOf(false);
  if (changes.length === 0 || older === 0) return { why: "the newest change of sBTC's signers Hiro lists is not the set the registry names" };
  if (older < 0) return { since: changes[changes.length - 1].height, returned: false, before: null };
  return { since: changes[older - 1].height, returned: mine.indexOf(true, older) >= 0, before: changes[older].set };
}

/**
 * One page of the address's confirmed history, newest first. Each transaction must be confirmed in a whole block, each
 * input must say what it spends (a block's own reward spends nothing) and each output carry a whole value. A transaction
 * that spends from the address pays out every output that does not return to it; one that does not pays out nothing.
 */
export function parsePayoutPage(answer: ReserveAnswer, address: string): { txs: { txid: string; height: number; paid: number }[] } | { why: string } {
  if ("failed" in answer) return { why: `mempool.space did not give the history of the signers' address ${address} (${answer.failed})` };
  const bad = { why: `mempool.space gave a history for the signers' address ${address} that does not check` };
  if (!Array.isArray(answer.body)) return bad;
  const txs: { txid: string; height: number; paid: number }[] = [];
  for (const t of answer.body) {
    const { txid, status, vin, vout } = t && typeof t === "object" ? t as Record<string, unknown> : {} as Record<string, unknown>;
    const height = status && typeof status === "object" && (status as Record<string, unknown>).confirmed === true
      ? (status as Record<string, unknown>).block_height : undefined;
    if (typeof txid !== "string" || !/^[0-9a-f]{64}$/.test(txid) || !Number.isSafeInteger(height) || !Array.isArray(vin) || !Array.isArray(vout)) return bad;
    if (txs.length > 0 && (height as number) > txs[txs.length - 1].height) return bad;
    let spends = false;
    for (const input of vin) {
      const { prevout: prev, is_coinbase } = input && typeof input === "object" ? input as Record<string, unknown> : {} as Record<string, unknown>;
      if (is_coinbase === true && vin.length === 1) continue;
      if (!prev || typeof prev !== "object") return bad;
      const { scriptpubkey_address: from, value } = prev as Record<string, unknown>;
      if (from !== address) continue;
      if (!Number.isSafeInteger(value) || (value as number) < 0) return bad;
      spends = true;
    }
    let paid = 0;
    for (const output of vout) {
      const value = output && typeof output === "object" ? (output as Record<string, unknown>).value : undefined;
      if (!Number.isSafeInteger(value) || (value as number) < 0) return bad;
      if ((output as Record<string, unknown>).scriptpubkey_address !== address) paid += value as number;
    }
    txs.push({ txid, height: height as number, paid: spends ? paid : 0 });
  }
  return { txs };
}

/** One signer's key as it signs for the reserve: the registry key moved along m/0/0, its x coordinate. */
export function signerSigningKey(compressedHex: string): Buffer {
  let key: Uint8Array = Buffer.from(compressedHex, "hex");
  let chain: Buffer = createHash("sha256").update(SIGNER_CHAIN_CODE_DOMAIN).update(key).digest();
  for (let step = 0; step < 2; step++) {
    const i = createHmac("sha512", chain).update(key).update(Buffer.from([0, 0, 0, 0])).digest();
    const child = ecc.pointAddScalar(key, i.subarray(0, 32), true);
    if (!child) throw new Error("a signer key did not derive");
    key = child;
    chain = i.subarray(32);
  }
  return Buffer.from(key.subarray(1));
}

/** The signers' spending script: their keys sorted, one CHECKSIG then CHECKSIGADD each, then the threshold, NUMEQUAL. */
export function signersScript(set: SignerSet): Buffer {
  const keys = set.keys.map(signerSigningKey).sort(Buffer.compare);
  if (keys.length < 1 || keys.length > 16 || !(set.threshold >= 1 && set.threshold <= keys.length)) throw new Error("not a signer set sBTC allows");
  if (keys.some((k, i) => i > 0 && k.equals(keys[i - 1]))) throw new Error("two signer keys are the same");
  const parts = keys.map((k, i) => Buffer.concat([Buffer.from([0x20]), k, Buffer.from([i === 0 ? 0xac : 0xba])]));
  return Buffer.concat([...parts, Buffer.from([0x50 + set.threshold, 0x9c])]);
}

function reserveTaggedHash(tag: string, data: Buffer): Buffer {
  const t = createHash("sha256").update(tag).digest();
  return createHash("sha256").update(t).update(t).update(data).digest();
}

/** A mainnet witness version 1 address for a 32-byte program, in bech32m. */
function reserveBech32m(program: Uint8Array): string {
  const charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const words = [1];
  let acc = 0;
  let bits = 0;
  for (const byte of program) {
    acc = ((acc << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) { bits -= 5; words.push((acc >> bits) & 31); }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of [3, 3, 0, 2, 3, ...words, 0, 0, 0, 0, 0, 0]) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i];
  }
  chk ^= 0x2bc830a3;
  const checksum = Array.from({ length: 6 }, (_, i) => (chk >>> (5 * (5 - i))) & 31);
  return "bc1" + [...words, ...checksum].map((w) => charset[w]).join("");
}

/** The address that holds the reserve for a signer set: one script leaf under SIGNERS_INTERNAL_KEY. */
export function signersAddress(set: SignerSet): string {
  const script = signersScript(set);
  const size = script.length < 0xfd ? Buffer.from([script.length]) : Buffer.from([0xfd, script.length & 0xff, script.length >> 8]);
  const leaf = reserveTaggedHash("TapLeaf", Buffer.concat([Buffer.from([0xc0]), size, script]));
  const internal = Buffer.from(SIGNERS_INTERNAL_KEY, "hex");
  const output = ecc.xOnlyPointAddTweak(internal, reserveTaggedHash("TapTweak", Buffer.concat([internal, leaf])));
  if (!output) throw new Error("the taproot tweak failed");
  return reserveBech32m(output.xOnlyPubkey);
}

/** Null when the derivation gives sBTC's own address for its test key set; otherwise what went wrong. */
export function reserveSelfTest(derive: (set: SignerSet) => string = signersAddress): string | null {
  try {
    const got = derive({ keys: [...RESERVE_SELF_TEST.keys], threshold: RESERVE_SELF_TEST.threshold });
    return got === RESERVE_SELF_TEST.address ? null : `the signer address derivation gave ${got} for sBTC's test key set, expected ${RESERVE_SELF_TEST.address}`;
  } catch (e) {
    return `the signer address derivation failed on sBTC's test key set (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** An amount as people write it: thousands grouped, up to eight decimals. */
export function reserveAmount(x: number): string {
  return x.toLocaleString("en-US", { maximumFractionDigits: 8 });
}

/** The share of the supply a balance covers. */
const reserveRatio = (sats: number, sbtc: number) => sats / 1e8 / sbtc;

/**
 * A share cut to `digits` decimals, never rounded up. Every verdict is "at or above a line" or "under it", so a share
 * rounded up could print as on a line it is under: 99.4996% said as 99.50% beside RED, which means under 99.5%.
 * `under` is the line the verdict put the share below, and the cut stays below it whatever the arithmetic did. The
 * allowance is for division alone: 1,239.752 over 2,480 is 49.99% and comes out a hair under it. It is no more
 * than one satoshi's share of any supply up to 1,000,000 BTC, so below that it never lifts a share that is really short of
 * a step by a satoshi or more.
 */
export function reserveFloor(x: number, digits: number, under = Infinity): number {
  const unit = 10 ** digits;
  const steps = Math.floor((x + 1e-14) * unit);
  const line = Math.round(under * unit);
  return (steps >= line ? line - 1 : steps) / unit;
}

/** The line a verified reading's share is under, by its signal. GREEN is under none. */
export const reserveLine = (signal: "GREEN" | "YELLOW" | "RED") =>
  signal === "RED" ? RESERVE_YELLOW : signal === "YELLOW" ? RESERVE_GREEN : Infinity;

/** A share of the supply as a percentage with two decimals, rounded down and kept under the line named. */
export const reservePercent = (x: number, under = Infinity) => `${(reserveFloor(x, 4, under) * 100).toFixed(2)}%`;

/** What the address holds against the supply, said. */
const reserveHeld = (address: string, btc: number, sbtc: number) =>
  `the signers' address ${address} holds ${reserveAmount(btc)} BTC against ${reserveAmount(sbtc)} sBTC in circulation`;

/**
 * A balance and a supply that were both read, as a reading. At GREEN the history is not needed (null). Under it, what
 * the address paid elsewhere in the window counts as withdrawals still settling: it can soften a gap to YELLOW, never
 * make GREEN, and only what it leaves is RED. Payouts that could not all be counted (`cut`) may cover the gap or not, so
 * that is never RED either. Under RESERVE_ROTATION_FLOOR the reading is verified only with `since`,
 * the Bitcoin block its signers took over at, given when the reserve is known to have reached the address.
 */
export function reserveReading(address: string, sats: number, sbtc: number, history: ReserveHistory | null, since: number | null = null): ReserveReading {
  const btc = sats / 1e8;
  const ratio = reserveRatio(sats, sbtc);
  const figures = { ratio, btc_reserve: btc, sbtc_circulating: sbtc, signer_address: address };
  if (ratio >= RESERVE_GREEN) {
    return { verified: true, signal: "GREEN", ...figures, paid_out_btc: null, settling: false, window: null, since_block: null, cut: null };
  }
  const low = !(ratio >= RESERVE_ROTATION_FLOOR);
  if (!history || (low && since === null)) {
    return {
      verified: false,
      why: low
        ? `${reserveHeld(address, btc, sbtc)}, under half. ${RESERVE_FILLING}`
        : `the history of the signers' address ${address} was not read`,
      btc_reserve: null, sbtc_circulating: sbtc, signer_address: address,
    };
  }
  const covered = reserveRatio(sats + history.paid, sbtc);
  return {
    verified: true, signal: covered >= RESERVE_YELLOW || history.cut !== null ? "YELLOW" : "RED", ...figures,
    paid_out_btc: history.paid / 1e8, settling: covered >= RESERVE_GREEN, window: history.window,
    since_block: low ? since : null, cut: history.cut,
  };
}

/** Why an address that the reserve is not known to have reached is not read either way. */
const RESERVE_FILLING = "An address looks like that while the signers are still moving the reserve to it, so it is not read either way";

/** "fully backed" only when the bitcoin held is at least the sBTC in circulation; just under it, how close. */
export function reserveBacking(ratio: number): string {
  return ratio >= 1 ? "fully backed" : "backed within 0.1%";
}

/**
 * A verified reading under GREEN, said: the gap, and the payouts in the window. Payouts are not matched to withdrawal
 * requests, so payouts that cover the gap are said as what they look like, never as their proven cause.
 */
export function reserveShortfall(reading: Extract<ReserveReading, { verified: true }>): string {
  const held = reserveHeld(reading.signer_address, reading.btc_reserve, reading.sbtc_circulating);
  const low = reading.since_block !== null;
  const share = reservePercent(reading.ratio, low ? RESERVE_ROTATION_FLOOR : reserveLine(reading.signal));
  const paid = reading.paid_out_btc ?? 0;
  // Said only where the payouts added back leave it under the same line. From whole satoshis, as the verdict was.
  const covered = reservePercent(reserveRatio(Math.round(reading.btc_reserve * 1e8) + Math.round(paid * 1e8), reading.sbtc_circulating), reserveLine(reading.signal));
  const { blocks, stalled } = reading.window ?? { blocks: RESERVE_SETTLING_BLOCKS, stalled: 0 };
  const inWindow = `in the last ${blocks} Bitcoin blocks${stalled > 0 ? ` (no Stacks block was reported for at least ${stalled} of them, and no withdrawal can finish without one)` : ""}`;
  if (reading.cut !== null) {
    return `${held} (${share}). Its newest ${reading.cut} transactions are all ${inWindow}, and this check reads no more than those, so what it paid out may not all be counted (${reserveAmount(paid)} BTC in the ones read). Until fewer reach it, this check cannot tell a loss from a withdrawal still settling${low ? " or the signers moving the reserve" : ""}. Anyone can add to them with small payments, so a gap that lasts may be a loss`;
  }
  if (reading.settling || (low && reading.signal === "YELLOW")) {
    const looksLike = low
      ? "a very large withdrawal still settling, or the signers moving the reserve to a new address, looks like"
      : "a withdrawal still settling looks like";
    const until = stalled > 0
      ? `Once Stacks has kept up with ${RESERVE_SETTLING_BLOCKS} Bitcoin blocks after those payouts they no longer count`
      : `Once those payouts are ${RESERVE_SETTLING_BLOCKS} blocks old they no longer count`;
    return `${held} (${share}), and it paid out ${reserveAmount(paid)} BTC ${inWindow}, which is what ${looksLike}. It cannot yet be told apart from a loss. ${until}, and a gap still there is a shortfall, RED under 99.5%`;
  }
  if (low) {
    // The longest thing this check says, and what shows it gives a reason 800 characters. So the stall is left out
    // here, where nobody is waiting on the window to pass; every reading that is waiting on it says it.
    const span = `in the last ${blocks} Bitcoin blocks`;
    const after = paid > 0 ? `; with the ${reserveAmount(paid)} BTC it paid out ${span} added back, ${covered}` : `, with no payout ${span} to explain it`;
    const either = reading.ratio >= RESERVE_PART_LEFT
      ? "Some is still there; when the signers moved it in October 2026 they left none. Either the rest is gone"
      : "Either the bitcoin is gone";
    return `over half of the bitcoin behind sBTC is missing: ${held} (${share})${after}. It held the reserve under these signers, in charge since Bitcoin block ${reading.since_block}, so it is not one still being filled. ${either}, or the signers now keep it at a kind of address this check does not know`;
  }
  const after = paid > 0
    ? `; with the ${reserveAmount(paid)} BTC it paid out ${inWindow} added back, ${covered}`
    : `, with no payout ${inWindow} to explain it`;
  return reading.signal === "RED"
    ? `BTC reserve covers only ${share} of circulating sBTC (${held})${after}`
    : `${held} (${share})${reading.ratio >= RESERVE_YELLOW ? ", just under full backing" : ""}${after}`;
}

/**
 * The reserve now: the derivation checked first, then the registry's signer set and the token's supply, then the
 * balance of the address the signer set gives. Any read that fails, or any answer that does not check, is a reason.
 */
export async function readReserve(io: ReserveIo): Promise<ReserveReading> {
  const unverified = (why: string, sbtc: number | null = null, address: string | null = null): ReserveReading =>
    ({ verified: false, why, btc_reserve: null, sbtc_circulating: sbtc, signer_address: address });
  const broken = reserveSelfTest();
  if (broken) return unverified(broken);
  const [signers, supply] = await Promise.all([
    reserveAsk(() => io.callRead(RESERVE_REGISTRY, "get-current-signer-data")),
    reserveAsk(() => io.callRead(RESERVE_TOKEN, "get-total-supply")),
  ]);
  const set = parseSignerSet(signers);
  const total = parseSupply(supply);
  const sbtc = "sbtc" in total ? total.sbtc : null;
  if ("why" in set) return unverified(set.why, sbtc);
  if ("why" in total) return unverified(total.why);
  let address: string;
  try {
    address = signersAddress(set);
  } catch (e) {
    return unverified(`the signers' address could not be derived (${e instanceof Error ? e.message : String(e)})`, sbtc);
  }
  const balance = parseAddressBalance(await reserveAsk(() => io.addressInfo(address)), address);
  if ("why" in balance) return unverified(balance.why, sbtc, address);
  // Only a balance under GREEN needs the history: payouts can explain a gap, never close one.
  const ratio = reserveRatio(balance.sats, total.sbtc);
  if (ratio >= RESERVE_GREEN) return reserveReading(address, balance.sats, total.sbtc, null);
  let since: number | null = null;
  if (!(ratio >= RESERVE_ROTATION_FLOOR)) {
    const reached = await readReserveReached(io, address, set, balance, total.sbtc);
    if ("why" in reached) return { ...unverified(reached.why, sbtc, address), ...(reached.needs_update ? { needs_update: true as const } : {}) };
    since = reached.since;
  }
  const history = await readReserveHistory(io, address, balance.count);
  if ("why" in history) return unverified(history.why, sbtc, address);
  return reserveReading(address, balance.sats, total.sbtc, history, since);
}

/** A read, its failure kept as an answer: a read that throws is a read that failed, never a crash. */
function reserveAsk(read: () => Promise<ReserveAnswer>): Promise<ReserveAnswer> {
  return Promise.resolve().then(read).catch((e: unknown): ReserveAnswer => ({ failed: e instanceof Error ? e.message : String(e) }));
}

/**
 * For an address holding under RESERVE_ROTATION_FLOOR: the Bitcoin block its signers took over at, when the reserve is
 * known to have reached it since, or why that is not known. When it is not, where the reserve was before says more: still
 * at the address of the signers before them, or at neither. Neither is no proof of a loss, because the signers can change
 * and move to a kind of address this check does not know in one step, but it is said.
 */
async function readReserveReached(
  io: ReserveIo, address: string, set: SignerSet, balance: { sats: number; received: number }, sbtc: number,
): Promise<{ since: number } | { why: string; needs_update?: true }> {
  const under = `${reserveHeld(address, balance.sats / 1e8, sbtc)}, under half`;
  const unread = (why: string) => ({ why: `${under}, and whether it held the reserve before could not be checked: ${why}` });
  const changes: SignerChange[] = [];
  for (let page = 0, total = Infinity; page * RESERVE_CHANGES_PAGE < total; page++) {
    const read = parseSignerChanges(await reserveAsk(() => io.signerChanges(page * RESERVE_CHANGES_PAGE)), page * RESERVE_CHANGES_PAGE);
    if ("why" in read) return unread(read.why);
    // Every page says how long the whole list is. Past what this check reads, reading again cannot succeed, since the
    // list only grows: said as that at the first page that shows it, before a later page can fail and be the reason.
    if (read.total > RESERVE_CHANGES_PAGE * RESERVE_CHANGES_PAGES) {
      return { ...unread(`sBTC's signers contract lists ${read.total} transactions, and this check reads no more than ${RESERVE_CHANGES_PAGE * RESERVE_CHANGES_PAGES}. Reading again will not change that: this skill needs updating`), needs_update: true };
    }
    changes.push(...read.changes);
    total = read.total;
  }
  const took = signersTookOver(changes, set);
  if ("why" in took) return unread(took.why);
  const half = (sats: number) => reserveRatio(sats, sbtc) >= RESERVE_ROTATION_FLOOR;
  if (half(balance.received) && !took.returned) return { since: took.since };

  let old: string | null = null;
  try {
    old = took.before && signersAddress(took.before);
  } catch {
    // Not a set this check can give an address for: said without it.
  }
  const before = old && parseAddressBalance(await reserveAsk(() => io.addressInfo(old as string)), old);
  if (!before || "why" in before || !half(before.received)) return { why: `${under}. ${RESERVE_FILLING}` };
  const there = `the address the signers used before it, ${old}, holds ${reserveAmount(before.sats / 1e8)} BTC`;
  return {
    why: half(before.sats)
      ? `${under}, and ${there}. ${RESERVE_FILLING}`
      : `${under}, and so does the one before it: ${there}. It can look like that for a short while as the signers move the reserve. If it goes on, the reserve is gone or the signers keep it at a kind of address this check does not know, so it is not read either way`,
  };
}

/** What the address paid out in the window, from its confirmed history of `count` transactions, newest first. */
async function readReserveHistory(io: ReserveIo, address: string, count: number): Promise<ReserveHistory | { why: string }> {
  const [tipRead, blocksRead] = await Promise.all([reserveAsk(() => io.tipHeight()), reserveAsk(() => io.stacksBurnBlocks())]);
  const tip = parseTipHeight(tipRead);
  if ("why" in tip) return tip;
  const stacks = parseStacksBurnBlocks(blocksRead);
  if ("why" in stacks) return stacks;
  const window = settlingWindow(tip.height, stacks.heights);
  if (!window) return { why: "Hiro's list of Bitcoin blocks does not reach back far enough" };

  let paid = 0;
  let after: string | null = null;
  let lowest = Infinity;
  // A transaction listed twice, on one page or across two, is one payout: counted twice it could explain away a real gap.
  const ids = new Set<string>();
  for (let page = 0; page < RESERVE_HISTORY_PAGES; page++) {
    const read = parsePayoutPage(await reserveAsk(() => io.addressTxs(address, after)), address);
    if ("why" in read) return read;
    if (read.txs.length > 0 && read.txs[0].height > lowest) return { why: `mempool.space gave the history of the signers' address ${address} out of order` };
    const before = ids.size;
    for (const tx of read.txs) {
      if (ids.has(tx.txid)) continue;
      ids.add(tx.txid);
      if (tx.height >= window.from) paid += tx.paid;
    }
    // A page of nothing new is not the next page: reading on from it would only count the same ones again.
    if (read.txs.length > 0 && ids.size === before) return { why: `mempool.space gave the same page of the history of the signers' address ${address} twice` };
    const seen = ids.size;
    const last = read.txs[read.txs.length - 1];
    if (last && last.height < window.from) return { window, paid, cut: null };
    // The history ends inside the window: true of an address this new, so all of it must be here.
    if (!last && seen < count) return { why: `mempool.space gave ${seen} of the ${count} transactions of the signers' address ${address}` };
    if (!last) return { window, paid, cut: null };
    lowest = last.height;
    after = last.txid;
  }
  return { window, paid, cut: ids.size };
}
// End of the shared sBTC reserve block.


// ── Reads ───────────────────────────────────────────────────────────────────

/** One answer's JSON body, or why there is none. Never retried: a throttled answer is a failed read, said as one. */
async function answerOf(url: string, init: RequestInit = {}): Promise<ReserveAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...(init.headers as Record<string, string> | undefined) },
    });
    if (res.status === 429) return { failed: "throttled, HTTP 429" };
    if (!res.ok) return { failed: `HTTP ${res.status}` };
    try {
      return { body: await res.json() };
    } catch {
      return { failed: "the answer was not JSON" };
    }
  } catch (e) {
    return { failed: e instanceof Error && e.name === "AbortError" ? "timed out" : "the request failed" };
  } finally {
    clearTimeout(timer);
  }
}

/** The reserve's reads on mainnet: Hiro for the two contracts, mempool.space for the address and its history. */
const liveReserveIo: ReserveIo = {
  callRead: (contractId, fn) => {
    const [addr, name] = contractId.split(".");
    return answerOf(`${HIRO_API}/v2/contracts/call-read/${addr}/${name}/${fn}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sender: addr, arguments: [] }),
    });
  },
  addressInfo: (address) => answerOf(`${MEMPOOL_API}/address/${address}`),
  tipHeight: () => answerOf(`${MEMPOOL_API}/blocks/tip/height`),
  addressTxs: (address, after) => answerOf(`${MEMPOOL_API}/address/${address}/txs/chain${after ? `/${after}` : ""}`),
  stacksBurnBlocks: () => answerOf(`${HIRO_API}/extended/v2/burn-blocks?limit=30`),
  signerChanges: (skip) => answerOf(`${HIRO_API}/extended/v2/addresses/${RESERVE_SIGNERS}/transactions?limit=${RESERVE_CHANGES_PAGE}&offset=${skip}`),
};

/**
 * The peg from the two price answers. The figure compares Bitflow's sBTC market price with CoinGecko's Bitcoin price,
 * and exists only when the two pass the shared rule (under 3% apart, CoinGecko's figure live), so it can never show
 * more than a 3% gap: past that there is no figure, and the reason is said.
 */
export function pegReading(bitflow: PriceAnswer, coingecko: PriceAnswer, nowS: number): PegReading {
  const checked = checkedPrices(bitflow, coingecko, nowS);
  const btc = checked.usd.sbtc;
  const sbtc = "body" in bitflow ? bitflowPrices(bitflow.body).get(PRICE_SOURCES.sbtc.bitflow) : undefined;
  if (btc === null || sbtc === undefined) {
    return { sbtc_usd: null, btc_usd: null, deviation_pct: null, why: checked.unread.sbtc ?? "no sBTC price was read" };
  }
  return { sbtc_usd: sbtc, btc_usd: btc, deviation_pct: (sbtc - btc) / btc * 100, why: null };
}

async function readPeg(): Promise<PegReading> {
  const [bitflow, coingecko] = await Promise.all([
    answerOf(BITFLOW_POOLS_URL),
    answerOf(`${COINGECKO_PRICE_URL}?ids=${PRICE_SOURCES.sbtc.coingecko}&vs_currencies=usd&include_last_updated_at=true`),
  ]);
  return pegReading(bitflow, coingecko, Date.now() / 1000);
}

/** mempool.space's fastest fee, or null when it was not read as a number. Never a stand-in zero. */
async function readFees(): Promise<Fees | null> {
  const answer = await answerOf(`${MEMPOOL_API}/v1/fees/recommended`);
  const fastest = "body" in answer && answer.body && typeof answer.body === "object" ? (answer.body as Record<string, unknown>).fastestFee : undefined;
  if (typeof fastest !== "number" || !Number.isFinite(fastest) || fastest < 0) return null;
  return { fastestFee: fastest, congestion: fastest <= 5 ? "low" : fastest <= 30 ? "medium" : "high" };
}

/** The chain tips Hiro reports, or null when either was not read as a block height. */
async function readHeights(): Promise<Heights | null> {
  const answer = await answerOf(`${HIRO_API}/v2/info`);
  const info = "body" in answer && answer.body && typeof answer.body === "object" ? answer.body as Record<string, unknown> : {};
  const { stacks_tip_height: stacks, burn_block_height: btc } = info;
  if (!Number.isSafeInteger(stacks) || !Number.isSafeInteger(btc) || (stacks as number) <= 0 || (btc as number) <= 0) return null;
  return { stacks: stacks as number, btc: btc as number };
}

// ── The audit ───────────────────────────────────────────────────────────────

/**
 * The audit from its readings. A reserve that could not be verified is status "error", signal DATA_UNAVAILABLE, no
 * ratio and no score, and says so: it is never RED, never a percentage, never advice to exit. Only a verified
 * reading below RESERVE_YELLOW is RED, and only RED is critical. RED advises an exit only when the bitcoin was found
 * short, not when it is missing from its address. The peg, fees and heights only move the score.
 */
export function auditFrom(
  reading: ReserveReading, peg: PegReading, fees: Fees | null, heights: Heights | null, threshold = 80,
): AuditResult {
  if (!reading.verified) {
    return {
      status:         "error",
      score:          null,
      risk_level:     "unknown",
      hodlmm_signal:  "DATA_UNAVAILABLE",
      reserve_ratio:  null,
      breakdown:      null,
      recommendation: `Could not verify the sBTC reserve: ${reading.why}. This is not a finding that sBTC is unbacked, and nothing here says to exit. Do not add HODLMM liquidity on this reading${reading.needs_update ? "." : "; run the check again later."}`,
      alert:          true,
      error:          reading.why,
    };
  }

  const rr = reading.ratio;
  const held = `${reserveAmount(reading.btc_reserve)} BTC at the signers' address ${reading.signer_address} against ${reserveAmount(reading.sbtc_circulating)} sBTC in circulation`;
  let score = 100;
  const issues: string[] = [];

  // The peg (at most 30 points): it exists only within the 3% the price rule allows, so it can never be severe.
  if (peg.why === null) {
    const dev = Math.abs(peg.deviation_pct);
    if (dev > 2) {
      score -= 30;
      issues.push(`notable peg deviation ${dev.toFixed(2)}% (>2%)`);
    } else if (dev > 0.5) {
      score -= 10;
      issues.push(`minor peg deviation ${dev.toFixed(2)}%`);
    }
  }

  // The reserve (at most 30 points), said by its signal, with what recent payouts do and do not explain.
  if (reading.signal === "RED") {
    score -= 30;
    issues.push(reserveShortfall(reading));
  } else if (reading.signal === "YELLOW") {
    score -= 15;
    issues.push(reserveShortfall(reading));
  }

  // Bitcoin fees (at most 20 points): a peg-out costs more when they are high.
  if (fees?.congestion === "high") {
    score -= 20;
    issues.push(`high mempool congestion (${fees.fastestFee} sat/vB) raises peg-out cost`);
  } else if (fees?.congestion === "medium") {
    score -= 5;
  }

  score = Math.max(0, score);
  // The status never contradicts the signal, and only a verified RED is critical: the peg and fees can lower the
  // score, never turn it into advice to exit.
  if (reading.signal === "RED") score = 0;
  else if (reading.signal === "YELLOW") score = Math.min(score, 50);

  const risk_level: AuditResult["risk_level"] = score >= 80 ? "low" : score >= 50 ? "medium" : "high";
  const status: AuditResult["status"] = reading.signal === "RED" ? "critical" : score >= 80 ? "ok" : "warning";
  const pegNote = peg.why === null ? "" : ` No peg figure this run: ${peg.why}.`;
  const backing = reading.signal === "GREEN" ? `sBTC is ${reserveBacking(rr)}: ${held}.` : "";
  const hold = reading.signal === "YELLOW" ? " Do not add HODLMM liquidity while it reads YELLOW." : "";
  // Missing from its address is not measured short: the signers may keep it where this check does not look, as in October
  // 2026, so that never comes with advice to exit.
  const advice = reading.since_block === null
    ? "Exit HODLMM bins and pause operations."
    : "Do not add HODLMM liquidity. This check cannot tell which, so on its own it is not a reason to exit: look for word from sBTC on where its reserve is.";

  const recommendation = issues.length === 0
    ? `${backing}${pegNote}${peg.why === null ? " Peg is healthy." : ""} HODLMM entry is safe.`
    : status === "critical"
      ? `Reserve health degraded: ${issues.join("; ")}.${pegNote} ${advice}`
      : `${backing ? `${backing} ` : ""}Watch: ${issues.join("; ")}.${pegNote}${hold} Monitor closely.`;

  return {
    status,
    score,
    risk_level,
    hodlmm_signal:  reading.signal,
    reserve_ratio:  rr,
    breakdown: {
      price_deviation_pct: peg.deviation_pct,
      reserve_ratio:       rr,
      mempool_congestion:  fees?.congestion ?? null,
      fee_sat_vb:          fees?.fastestFee ?? null,
      stacks_block_height: heights?.stacks ?? null,
      btc_block_height:    heights?.btc ?? null,
      sbtc_circulating:    reading.sbtc_circulating,
      btc_reserve:         reading.btc_reserve,
      signer_address:      reading.signer_address,
      reserve_left_address: reading.since_block !== null,
      btc_price_usd:       peg.btc_usd,
      sbtc_price_usd:      peg.sbtc_usd,
      peg_source:          peg.why === null ? "Bitflow's sBTC price against CoinGecko's Bitcoin price, agreeing within 3%" : `none: ${peg.why}`,
    },
    recommendation: recommendation.trim(),
    alert: score < threshold,
  };
}

/** The reads `runAudit` makes, each passed in only by tests. */
export interface AuditDeps {
  reserveIo?: ReserveIo;
  peg?: () => Promise<PegReading>;
  fees?: () => Promise<Fees | null>;
  heights?: () => Promise<Heights | null>;
}

/**
 * Run the sBTC Proof-of-Reserve audit.
 *
 * @param threshold - Alert threshold (0-100). Scores below this set alert=true. Default: 80.
 * @returns AuditResult with hodlmm_signal, reserve_ratio, score, and full breakdown.
 *
 * @example
 * import { runAudit } from "../sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts"
 *
 * const audit = await runAudit()
 * if (audit.hodlmm_signal === "RED" && audit.breakdown?.reserve_left_address) console.log("sBTC reserve missing from its address: gone, or moved. Add nothing, and find out which")
 * else if (audit.hodlmm_signal === "RED") console.log("sBTC reserve verified below its backing")
 * if (audit.hodlmm_signal === "DATA_UNAVAILABLE") console.log("could not verify: do not add liquidity, do not exit on this")
 */
export async function runAudit(threshold = 80, deps: AuditDeps = {}): Promise<AuditResult> {
  const unpegged = (e: unknown): PegReading =>
    ({ sbtc_usd: null, btc_usd: null, deviation_pct: null, why: `the prices could not be read (${e instanceof Error ? e.message : String(e)})` });
  try {
    const [reading, peg, fees, heights] = await Promise.all([
      readReserve(deps.reserveIo ?? liveReserveIo),
      (deps.peg ?? readPeg)().catch(unpegged),
      (deps.fees ?? readFees)().catch(() => null),
      (deps.heights ?? readHeights)().catch(() => null),
    ]);
    return auditFrom(reading, peg, fees, heights, threshold);
  } catch (e: unknown) {
    const why = `the audit failed (${e instanceof Error ? e.message : String(e)})`;
    return auditFrom({ verified: false, why, btc_reserve: null, sbtc_circulating: null, signer_address: null }, unpegged(e), null, null, threshold);
  }
}

// ── CLI commands ─────────────────────────────────────────────────────────────
async function runDoctor(): Promise<void> {
  const checks: { name: string; ok: boolean; detail: string }[] = [];

  const selfTest = reserveSelfTest();
  checks.push({
    name:   "Signer address derivation (sBTC's test key set)",
    ok:     selfTest === null,
    detail: selfTest ?? `gives ${RESERVE_SELF_TEST.address}, as sBTC does`,
  });

  const [reading, peg, fees, heights] = await Promise.all([readReserve(liveReserveIo), readPeg(), readFees(), readHeights()]);
  checks.push({
    name:   "sBTC reserve could be read (registry signer set, signers' address, token supply)",
    ok:     reading.verified,
    detail: reading.verified
      ? `${reading.signal}: ${reserveAmount(reading.btc_reserve)} BTC at ${reading.signer_address} against ${reserveAmount(reading.sbtc_circulating)} sBTC`
      : `could not verify: ${reading.why}`,
  });
  checks.push({
    name:   "sBTC and Bitcoin prices (Bitflow and CoinGecko agree)",
    ok:     peg.why === null,
    detail: peg.why === null ? `sBTC $${peg.sbtc_usd} on Bitflow, Bitcoin $${peg.btc_usd} on CoinGecko` : peg.why,
  });
  checks.push({ name: "mempool.space fees", ok: fees !== null, detail: fees ? `${fees.fastestFee} sat/vB` : "not read" });
  checks.push({ name: "Hiro Stacks API", ok: heights !== null, detail: heights ? `Stacks block ${heights.stacks}, Bitcoin block ${heights.btc}` : "not read" });

  console.log(JSON.stringify(doctorReport(checks, reading), null, 2));
}

/**
 * The doctor's answer. It checks the sources, so on its own "every source answered" would sit over a reserve that
 * reads RED and look like good news: the reading's signal is beside the status, and the message says it.
 */
export function doctorReport(checks: { name: string; ok: boolean; detail: string }[], reading: ReserveReading) {
  const allOk = checks.every((c) => c.ok);
  const signal: HodlmmSignal = reading.verified ? reading.signal : "DATA_UNAVAILABLE";
  const says = !reading.verified ? ""
    : reading.signal === "GREEN" ? ` The sBTC reserve reads GREEN: ${reserveBacking(reading.ratio)}.`
    : ` The sBTC reserve reads ${reading.signal}: ${reserveShortfall(reading)}. Use 'run' for what to do.`;
  return {
    status: !allOk ? "degraded" : signal === "GREEN" ? "ok" : signal === "RED" ? "critical" : "warning",
    hodlmm_signal: signal,
    checks,
    message: (allOk
      ? "Every source answered and the signers' address derivation checks, so a run can read the reserve."
      : "One or more checks did not pass, so a run may say it could not verify the reserve.") + says,
  };
}

// ── CLI wiring ───────────────────────────────────────────────────────────────
const program = new Command();

program
  .name("sbtc-proof-of-reserve")
  .description("sBTC Proof-of-Reserve Oracle: HODLMM pre-flight security check")
  .version("1.0.0");

program
  .command("doctor")
  .description("Check the signers' address derivation and every data source")
  .action(runDoctor);

program
  .command("install-packs")
  .description("No additional packs required")
  .action(() => {
    console.log(JSON.stringify({ status: "ok", message: "No packs required. Self-contained." }));
  });

program
  .command("run")
  .description("Run Proof-of-Reserve audit and output JSON with HODLMM signal")
  .option("--threshold <number>", "Alert threshold (0-100). Scores below this trigger alert=true", "80")
  .action(async (opts: { threshold: string }) => {
    const threshold = parseInt(opts.threshold, 10);
    const result    = await runAudit(isNaN(threshold) ? 80 : threshold);
    console.log(JSON.stringify(result, null, 2));

    if (result.status === "error")    process.exit(3);
    if (result.status === "critical") process.exit(2);
    if (result.status === "warning")  process.exit(1);
  });

// Only run CLI when this file is the entry point, not when imported as a module
if (import.meta.main) {
  program.parseAsync(process.argv).catch((err: unknown) => {
    console.error(JSON.stringify({ status: "error", error: err instanceof Error ? err.message : String(err) }));
    process.exit(3);
  });
}
