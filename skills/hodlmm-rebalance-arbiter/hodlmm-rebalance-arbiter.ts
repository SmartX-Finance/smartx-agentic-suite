#!/usr/bin/env bun
/**
 * hodlmm-rebalance-arbiter: Decision gate for HODLMM LP rebalancing.
 *
 * Consumes 2 independent signals:
 *   1. hodlmm-bin-guardian    → Is a rebalance needed? (bin drift, volume, slippage)
 *   2. sbtc-proof-of-reserve  → Is sBTC backed? (the signers' bitcoin against sBTC in circulation, read on chain)
 *
 * Outputs a single verdict: REBALANCE, BLOCKED, IN_RANGE, or DEGRADED.
 *
 * Does NOT execute transactions. Does NOT move funds.
 * It answers one question: "Should I rebalance right now, or wait?"
 *
 * Usage:
 *   bun run hodlmm-rebalance-arbiter/hodlmm-rebalance-arbiter.ts doctor
 *   bun run hodlmm-rebalance-arbiter/hodlmm-rebalance-arbiter.ts run --wallet <STX_ADDRESS>
 *   bun run hodlmm-rebalance-arbiter/hodlmm-rebalance-arbiter.ts run --wallet <STX_ADDRESS> --pool <id>
 */

import { createHash, createHmac } from "crypto";
import { Command } from "commander";
import * as ecc from "tiny-secp256k1";

// ── Constants ──────────────────────────────────────────────────────────────────

const FETCH_TIMEOUT_MS = 30_000;

const USER_AGENT = "bff-skills/hodlmm-rebalance-arbiter";

// Bitflow & Hiro API bases
const BITFLOW_BASE = "https://bff.bitflowapis.finance";
const HIRO_BASE = "https://api.mainnet.hiro.so";
const MEMPOOL_BASE = "https://mempool.space/api";

// HODLMM pool gates
const MIN_TVL_USD = 10_000;
const MIN_VOLUME_USD = 10_000;
const MAX_SLIPPAGE_PCT = 0.5;


// ── Types ──────────────────────────────────────────────────────────────────────

type SignalColor = "GREEN" | "YELLOW" | "RED" | "ERROR";
type ArbiterDecision = "REBALANCE" | "BLOCKED" | "IN_RANGE" | "DEGRADED";

interface BinGuardianSignal {
  color: SignalColor;
  needs_rebalance: boolean;
  active_bin: number;
  user_bin_range: { min: number; max: number; count: number } | null;
  in_range: boolean | null;
  /** Null when it could not be measured: a price it needs was not read. Never 0 for "not measured". */
  slippage_pct: number | null;
  /** The pool's figures from Bitflow's app list, each null when it did not come back as a number. */
  tvl_usd: number | null;
  volume_24h_usd: number | null;
  apr_24h_pct: number | null;
  pool_id: string;
  pair: string;
  raw_action: string;
}

/** The sBTC reserve as the arbiter reads it. ERROR, with every figure null, when it could not be verified. */
interface ReserveSignal {
  color: SignalColor;
  reserve_ratio: number | null;
  score: number | null;
  hodlmm_signal: string;
  sbtc_circulating: number | null;
  btc_reserve: number | null;
  signer_address: string | null;
  /** True only when the reserve is known to have reached the address and over half of it has left: gone, or moved where this check does not look. */
  reserve_left_address: boolean;
  /** Present, and true, only when the reserve could not be verified for a reason that trying again cannot cure: the skill must be updated. */
  needs_update?: true;
  recommendation: string;
}

interface ArbiterResult {
  status: "ok" | "degraded" | "error";
  decision: ArbiterDecision;
  reason: string;
  signals: {
    bin_guardian: BinGuardianSignal;
    sbtc_reserve: ReserveSignal;
  };
  blockers: string[];
  retry_after: string | null;
  pool_id: string;
  wallet: string;
  timestamp: string;
  error: string | null;
}

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

interface DoctorResult {
  status: "ok" | "degraded" | "error";
  checks: DoctorCheck[];
  message: string;
}

// ── Bitflow API types ──────────────────────────────────────────────────────────

interface AppPoolToken {
  contract: string;
  priceUsd: number;
  decimals: number;
  symbol: string;
}

interface AppPool {
  poolId: string;
  tvlUsd: number;
  volumeUsd1d: number;
  apr24h: number;
  binStep: number;
  tokens: { tokenX: AppPoolToken; tokenY: AppPoolToken };
}

interface QuotesPool {
  pool_id: string;
  active_bin: number;
  token_x: string;
  token_y: string;
  bin_step: number;
}

interface BinQuote {
  bin_id: number;
  price?: string;
}

interface BinsResponse {
  bins?: BinQuote[];
  active_bin_id?: unknown;
}

// ── Fetch helper ───────────────────────────────────────────────────────────────

/** The response, asking once more on a 429. Throws when the network fails or the timeout passes. */
async function fetchResponse(url: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (res.status !== 429) return res;
    await new Promise(r => setTimeout(r, 1500 + Math.random() * 1000));
    return await fetch(url, {
      ...init,
      headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...(init?.headers ?? {}) },
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchResponse(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json() as Promise<T>;
}

/**
 * A bin id, or null when the value is not one. Strict, as in hodlmm-bin-guardian: `Number()` alone turns
 * `null` and `""` into bin 0 and `"0x28d"` into 653, real bins that would move the edges of a position.
 */
function binIdOf(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isInteger(raw) && raw >= 0 ? raw : null;
  if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw);
  return null;
}

/**
 * The ids of the bins this wallet holds liquidity in, sorted. An empty list ONLY when the read worked and found
 * nothing: the endpoint's own 404 saying the wallet has no bins here, or bins that all read zero.
 *
 * Every other answer throws, so the verdict is DEGRADED. A failed read used to return an empty list, and an empty
 * list was then answered "No HODLMM position found ... Deploy liquidity first": a holder whose read timed out was
 * told to deploy liquidity they already have. An empty list is still "No HODLMM position found", now with no advice
 * to add anything, so a failed read must never be one.
 */
async function fetchHeldBinIds(wallet: string, poolId: string): Promise<number[]> {
  const unread = (why: string) => new Error(`could not read this wallet's position in ${poolId}: ${why}`);

  let res: Response;
  try {
    res = await fetchResponse(`${BITFLOW_BASE}/api/app/v1/users/${wallet}/positions/${poolId}/bins`);
  } catch (e: unknown) {
    throw unread(e instanceof Error ? e.message : String(e));
  }
  if (res.status === 404) {
    const body = await res.text().catch(() => "");
    if (/no pool bins/i.test(body)) return [];
    throw unread("the endpoint answered 404 without saying this wallet has no bins here");
  }
  if (!res.ok) throw unread(`HTTP ${res.status} from the positions endpoint`);

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw unread("the positions endpoint did not answer in JSON");
  }
  const d = typeof data === "object" && data !== null ? data as Record<string, unknown> : {};
  const raw = Array.isArray(data) ? data : [d.bins, d.data].find(Array.isArray) as unknown[] | undefined;
  if (!raw) throw unread("the positions endpoint answered in a shape this skill does not recognise");

  const bins = (raw as unknown[]).map((b) => {
    const r = typeof b === "object" && b !== null ? b as Record<string, unknown> : {};
    // The wallet's own share only. A bin's total `liquidity` is everyone's, and reading it claimed a position.
    const v = r.userLiquidity ?? r.user_liquidity;
    const liquidity = typeof v === "number" ? v
      : typeof v === "string" && v.trim() !== "" ? Number(v)
      : NaN;
    return { id: binIdOf(r.bin_id ?? r.binId), liquidity: Number.isFinite(liquidity) ? liquidity : null };
  });
  // Live data carries a figure on every bin, zero included, so a bin without one is a renamed or reshaped field.
  if (bins.some((b) => b.liquidity === null)) throw unread("a bin carried no liquidity figure this skill can read");
  // No holding is below zero. Filtered as "not above zero" it read as an empty bin, and a wallet as holding nothing.
  if (bins.some((b) => (b.liquidity as number) < 0)) throw unread("a bin carried a negative liquidity figure, which no holding can have");
  const held = bins.filter((b) => (b.liquidity as number) > 0);
  if (held.some((b) => b.id === null)) throw unread("a bin holding liquidity carried no id this skill can read");
  return held.map((b) => b.id as number).sort((a, z) => a - z);
}

// ── Signal 1: Bin Guardian (inline) ────────────────────────────────────────────

/** A number that came back as one, or null. */
function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * How far the pool's active bin sits from the market, in percent, or null with the reason when a figure it needs was
 * not read. The bin prices X in Y, so it is put in dollars with Y's own price before the two are compared: a pool
 * quoted in sBTC is otherwise compared in two different units.
 */
export function measureSlippage(
  appPool: AppPool | undefined, binsData: BinsResponse, activeBin: number,
): { pct: number; why: null } | { pct: null; why: string } {
  const x = appPool?.tokens?.tokenX, y = appPool?.tokens?.tokenY;
  const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  if (!appPool) return { pct: null, why: "the pool is not in Bitflow's app list" };
  if (!positive(x?.priceUsd)) return { pct: null, why: `no market price for ${x?.symbol ?? "the base coin"}` };
  if (!positive(y?.priceUsd)) return { pct: null, why: `no market price for ${y?.symbol ?? "the quote coin"}` };
  if (!Number.isInteger(x?.decimals) || !Number.isInteger(y?.decimals)) return { pct: null, why: "the coins' decimals were not given" };
  const raw = binsData.bins?.find(b => b.bin_id === activeBin)?.price;
  const binPrice = raw === undefined || raw === null ? Number.NaN : parseFloat(String(raw));
  if (!positive(binPrice)) return { pct: null, why: `no price for active bin ${activeBin}` };
  const binUsd = (binPrice / 1e8) * Math.pow(10, (x as AppPoolToken).decimals - (y as AppPoolToken).decimals) * (y as AppPoolToken).priceUsd;
  const pct = Math.abs(binUsd - (x as AppPoolToken).priceUsd) / (x as AppPoolToken).priceUsd * 100;
  return Number.isFinite(pct) ? { pct, why: null } : { pct: null, why: "the slippage did not compute to a number" };
}

async function fetchBinGuardianSignal(wallet: string, poolId: string): Promise<BinGuardianSignal> {
  const errorSignal = (msg: string): BinGuardianSignal => ({
    color: "ERROR",
    needs_rebalance: false,
    active_bin: 0,
    user_bin_range: null,
    in_range: null,
    slippage_pct: null,
    tvl_usd: null,
    volume_24h_usd: null,
    apr_24h_pct: null,
    pool_id: poolId,
    pair: "unknown",
    raw_action: msg,
  });

  try {
    // Fetch pool data from quotes API
    const quotesData = await fetchJson<{ pools?: QuotesPool[] }>(
      `${BITFLOW_BASE}/api/quotes/v1/pools`
    );
    const pool = (quotesData.pools ?? []).find(p => p.pool_id === poolId);
    if (!pool) return errorSignal(`Pool ${poolId} not found`);

    // Fetch app pool stats (TVL, volume, APR, prices)
    const appData = await fetchJson<{ data?: AppPool[] }>(`${BITFLOW_BASE}/api/app/v1/pools`);
    const appPool = (appData.data ?? []).find(p => p.poolId === poolId);

    // A figure that did not come back is unread, never 0: a 0 here once told an out-of-range holder they were in range.
    const tvl = finiteOrNull(appPool?.tvlUsd);
    const volume = finiteOrNull(appPool?.volumeUsd1d);
    const apr = finiteOrNull(appPool?.apr24h);
    const tokenXSymbol = appPool?.tokens?.tokenX?.symbol ?? "?";
    const tokenYSymbol = appPool?.tokens?.tokenY?.symbol ?? "?";
    const pair = `${tokenXSymbol}/${tokenYSymbol}`;

    // Fetch bin data for active bin and price
    const binsData = await fetchJson<BinsResponse>(
      `${BITFLOW_BASE}/api/quotes/v1/bins/${poolId}`
    );
    // Every range verdict depends on this. It used to fall back to bin 0, which put every holder out of range.
    const activeBin = binIdOf(binsData.active_bin_id) ?? binIdOf(pool.active_bin);
    if (activeBin === null) {
      return errorSignal(`could not read the active bin of ${poolId}, so whether a position is in range is unknown`);
    }

    // Throws when the read failed, which the catch below turns into ERROR.
    const activeBinIds = await fetchHeldBinIds(wallet, poolId);

    const inRange = activeBinIds.length > 0 ? activeBinIds.includes(activeBin) : null;
    const userBinRange = activeBinIds.length > 0
      ? { min: activeBinIds[0], max: activeBinIds[activeBinIds.length - 1], count: activeBinIds.length }
      : null;

    // Slippage: the active bin's price in dollars (Y per X, times Y's own price) against X's market price. Measured
    // only from figures that were read; otherwise null with the reason, never 0%, which once read as "safe".
    const slip = measureSlippage(appPool, binsData, activeBin);

    // Out of range is said as out of range whatever happens next: with the reason no rebalance is advised, or with the
    // figures that could not be read.
    let color: SignalColor = "GREEN";
    let action = "HOLD: position in range";
    let needsRebalance = false;
    if (inRange === null) {
      color = "YELLOW";
      // Only a read that worked reaches here empty; a failed one is ERROR above.
      action = "No position in this pool";
    } else if (!inRange) {
      const where = `active bin ${activeBin}, position ${userBinRange?.min}-${userBinRange?.max}`;
      const unread = [tvl === null ? "TVL" : "", volume === null ? "24h volume" : "", slip.pct === null ? `slippage (${slip.why})` : ""].filter(Boolean);
      if (unread.length > 0) {
        color = "ERROR";
        action = `Out of range (${where}), and the pool's ${unread.join(", ")} could not be read, so whether to rebalance is unknown`;
      } else {
        const usd = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
        const blocks = [
          (tvl as number) < MIN_TVL_USD ? `low TVL (${usd(tvl as number)}, under ${usd(MIN_TVL_USD)})` : "",
          (volume as number) < MIN_VOLUME_USD ? `low volume (${usd(volume as number)} in 24h, under ${usd(MIN_VOLUME_USD)})` : "",
          (slip.pct as number) > MAX_SLIPPAGE_PCT ? `high slippage (${(slip.pct as number).toFixed(2)}%, over ${MAX_SLIPPAGE_PCT}%)` : "",
        ].filter(Boolean);
        if (blocks.length > 0) {
          color = "YELLOW";
          action = `Out of range; rebalance not advised: ${blocks.join(", ")}`;
        } else {
          color = "RED";
          needsRebalance = true;
          action = `REBALANCE: out of range (${where})`;
        }
      }
    }

    return {
      color,
      needs_rebalance: needsRebalance,
      active_bin: activeBin,
      user_bin_range: userBinRange,
      in_range: inRange,
      slippage_pct: slip.pct === null ? null : parseFloat(slip.pct.toFixed(4)),
      tvl_usd: tvl === null ? null : Math.round(tvl),
      volume_24h_usd: volume === null ? null : Math.round(volume),
      apr_24h_pct: apr,
      pool_id: poolId,
      pair,
      raw_action: action,
    };
  } catch (err: unknown) {
    return errorSignal(err instanceof Error ? err.message : "Unknown error");
  }
}

// ── Signal 2: sBTC Reserve ─────────────────────────────────────────────────────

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

/** The reserve's reads through this skill's own requests, each failure kept as an answer. */
const arbiterReserveIo: ReserveIo = {
  callRead: (contractId, fn) => {
    const [addr, name] = contractId.split(".");
    return fetchJson<unknown>(`${HIRO_BASE}/v2/contracts/call-read/${addr}/${name}/${fn}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sender: addr, arguments: [] }),
    }).then((body): ReserveAnswer => ({ body }), (err: unknown): ReserveAnswer => ({ failed: err instanceof Error ? err.message : String(err) }));
  },
  addressInfo: (address) => fetchJson<unknown>(`${MEMPOOL_BASE}/address/${address}`)
    .then((body): ReserveAnswer => ({ body }), (err: unknown): ReserveAnswer => ({ failed: err instanceof Error ? err.message : String(err) })),
  tipHeight: () => fetchJson<unknown>(`${MEMPOOL_BASE}/blocks/tip/height`)
    .then((body): ReserveAnswer => ({ body }), (err: unknown): ReserveAnswer => ({ failed: err instanceof Error ? err.message : String(err) })),
  addressTxs: (address, after) => fetchJson<unknown>(`${MEMPOOL_BASE}/address/${address}/txs/chain${after ? `/${after}` : ""}`)
    .then((body): ReserveAnswer => ({ body }), (err: unknown): ReserveAnswer => ({ failed: err instanceof Error ? err.message : String(err) })),
  stacksBurnBlocks: () => fetchJson<unknown>(`${HIRO_BASE}/extended/v2/burn-blocks?limit=30`)
    .then((body): ReserveAnswer => ({ body }), (err: unknown): ReserveAnswer => ({ failed: err instanceof Error ? err.message : String(err) })),
  signerChanges: (skip) => fetchJson<unknown>(`${HIRO_BASE}/extended/v2/addresses/${RESERVE_SIGNERS}/transactions?limit=${RESERVE_CHANGES_PAGE}&offset=${skip}`)
    .then((body): ReserveAnswer => ({ body }), (err: unknown): ReserveAnswer => ({ failed: err instanceof Error ? err.message : String(err) })),
};

/** A reading as the arbiter's signal. One that could not be verified is ERROR with its reason, never RED. */
export function reserveSignalFrom(reading: ReserveReading): ReserveSignal {
  if (!reading.verified) {
    return {
      color: "ERROR",
      reserve_ratio: null,
      score: null,
      hodlmm_signal: "DATA_UNAVAILABLE",
      sbtc_circulating: reading.sbtc_circulating,
      btc_reserve: null,
      signer_address: reading.signer_address,
      reserve_left_address: false,
      recommendation: `Could not verify the sBTC reserve: ${reading.why}. This is not a finding that sBTC is unbacked.`,
      ...(reading.needs_update ? { needs_update: true as const } : {}),
    };
  }
  const { signal, ratio } = reading;
  const held = `${reserveAmount(reading.btc_reserve)} BTC at the signers' address against ${reserveAmount(reading.sbtc_circulating)} sBTC`;
  return {
    color: signal,
    // Cut, never rounded up: 0.9949996 printed as 0.995 would sit beside RED, which means under 0.995.
    reserve_ratio: reserveFloor(ratio, 6, reserveLine(signal)),
    score: signal === "RED" ? 70 : signal === "YELLOW" ? 85 : 100,
    hodlmm_signal: signal,
    sbtc_circulating: reading.sbtc_circulating,
    btc_reserve: reading.btc_reserve,
    signer_address: reading.signer_address,
    reserve_left_address: reading.since_block !== null,
    recommendation: signal === "GREEN"
      ? `sBTC ${reserveBacking(ratio)}: ${held}. Safe for HODLMM operations.`
      : signal === "YELLOW"
      ? `${reading.cut !== null ? "sBTC reserve below full backing, recent payouts not all counted" : reading.settling ? "sBTC reserve below full backing, covered by recent payouts" : ratio >= RESERVE_YELLOW ? "sBTC reserve slightly below 1:1" : "sBTC reserve below full backing, mostly covered by recent payouts"}: ${reserveShortfall(reading)}. Hold current positions, avoid new sBTC exposure.`
      : `${reading.since_block !== null ? "sBTC reserve missing from its address" : "sBTC reserve verified below its backing"}: ${reserveShortfall(reading)}. Do not rebalance into sBTC-paired pools.`,
  };
}

async function fetchReserveSignal(): Promise<ReserveSignal> {
  return reserveSignalFrom(await readReserve(arbiterReserveIo));
}

// ── Decision Gate ──────────────────────────────────────────────────────────────

function arbiterDecision(
  bin: BinGuardianSignal,
  reserve: ReserveSignal,
): { decision: ArbiterDecision; reason: string; blockers: string[]; retryAfter: string | null } {
  const blockers: string[] = [];

  // Any ERROR → DEGRADED, naming what could not be read so the person is never left guessing.
  if (bin.color === "ERROR") blockers.push(`bin_guardian: ${bin.raw_action}`);
  if (reserve.color === "ERROR") blockers.push(`sbtc_reserve: ${reserve.recommendation}`);

  if (blockers.length > 0) {
    return {
      decision: "DEGRADED",
      reason: `Cannot make decision, ${blockers.length} signal(s) unavailable (${blockers.join("; ")}). Do not rebalance on this result. ${reserve.needs_update ? "Retrying will not read the reserve until this skill is updated." : "Fix data sources before retrying."}`,
      blockers,
      retryAfter: null,
    };
  }

  // In range, or no position: nothing to rebalance.
  if (bin.in_range !== false) {
    return {
      decision: "IN_RANGE",
      reason: bin.in_range === null
        ? `No HODLMM position found for this wallet on pool ${bin.pool_id}, so there is nothing to rebalance.`
        : `Position in range at active bin ${bin.active_bin}. No rebalance needed. APR: ${bin.apr_24h_pct === null ? "not read" : `${bin.apr_24h_pct.toFixed(2)}%`}.`,
      blockers: [],
      retryAfter: null,
    };
  }

  // Out of range, with every figure read, and a pool gate says not now: said as out of range, with the gate.
  if (!bin.needs_rebalance) {
    return {
      decision: "BLOCKED",
      reason: `${bin.raw_action}. The position (bins ${bin.user_bin_range?.min ?? "?"}-${bin.user_bin_range?.max ?? "?"}, active bin ${bin.active_bin}) earns no fees until the price returns to it or it is moved.`,
      blockers: [`bin_guardian: ${bin.raw_action}`],
      retryAfter: null,
    };
  }

  // Rebalance needed: check sBTC reserve safety. A reserve below GREEN is worth reading again in an hour.
  const retryAt = new Date(Date.now() + 3600 * 1000).toISOString();
  // Cut, never rounded up: a ratio just under a line must not print as on it beside the verdict that it is under.
  const ratio = reserve.reserve_ratio === null || reserve.color === "ERROR" ? "unknown" : reserveFloor(reserve.reserve_ratio, 4, reserveLine(reserve.color)).toFixed(4);
  if (reserve.color === "RED") {
    blockers.push(`sbtc_reserve: RED, reserve ratio ${ratio}, ${reserve.reserve_left_address ? "missing from the signers' address" : "verified below its backing"}`);
    return {
      decision: "BLOCKED",
      reason: `Rebalance needed but blocked: the sBTC reserve ${reserve.reserve_left_address ? "is missing from the signers' address, so it is gone or kept at a kind of address this check does not know" : "was verified below its backing"} (ratio: ${ratio}). Moving capital ${reserve.reserve_left_address ? "before it is known which" : "while sBTC is short of bitcoin"} risks value loss. Left where it is, the position earns no fees. This verdict is about rebalancing only: it does not say the position is safe to keep.`,
      blockers,
      retryAfter: retryAt,
    };
  }

  // YELLOW: a rebalance moves sBTC exposure, so it waits for GREEN, as the engine's rebalance does.
  if (reserve.color === "YELLOW") {
    return {
      decision: "BLOCKED",
      reason: `Rebalance needed (bins out of range, active: ${bin.active_bin}, position: ${bin.user_bin_range?.min ?? "?"}-${bin.user_bin_range?.max ?? "?"}), but it waits until the sBTC reserve reads GREEN: it reads YELLOW, and nothing that moves sBTC exposure goes ahead until then. Check again in an hour. Withdrawing is not held back.`,
      blockers: [`sbtc_reserve: YELLOW, reserve ratio ${ratio}: ${reserve.recommendation}`],
      retryAfter: retryAt,
    };
  }

  // All GREEN → REBALANCE
  return {
    decision: "REBALANCE",
    reason: `All signals aligned. Bins out of range (active: ${bin.active_bin}, position: ${bin.user_bin_range?.min ?? "?"}-${bin.user_bin_range?.max ?? "?"}). Safe to rebalance.`,
    blockers: [],
    retryAfter: null,
  };
}

// ── Commands ───────────────────────────────────────────────────────────────────

async function runDoctor(): Promise<void> {
  const checks: DoctorCheck[] = [];

  // 1. Bitflow Quotes API (pools)
  try {
    const data = await fetchJson<{ pools?: QuotesPool[] }>(`${BITFLOW_BASE}/api/quotes/v1/pools`);
    const poolCount = data.pools?.length ?? 0;
    checks.push({ name: "Bitflow Quotes API", ok: poolCount > 0, detail: `${poolCount} pools` });
  } catch (e: unknown) {
    checks.push({ name: "Bitflow Quotes API", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 2. Bitflow App API (TVL, volume)
  try {
    const data = await fetchJson<{ data?: AppPool[] }>(`${BITFLOW_BASE}/api/app/v1/pools`);
    const poolCount = data.data?.length ?? 0;
    checks.push({ name: "Bitflow App API", ok: poolCount > 0, detail: `${poolCount} pools with stats` });
  } catch (e: unknown) {
    checks.push({ name: "Bitflow App API", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 3. Bitflow Bins API
  try {
    const data = await fetchJson<BinsResponse>(`${BITFLOW_BASE}/api/quotes/v1/bins/dlmm_1`);
    checks.push({ name: "Bitflow Bins API", ok: binIdOf(data.active_bin_id) !== null, detail: `active_bin=${data.active_bin_id}, ${data.bins?.length ?? 0} bins` });
  } catch (e: unknown) {
    checks.push({ name: "Bitflow Bins API", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 4. Hiro Stacks API (node info: used by sBTC reserve)
  try {
    const info = await fetchJson<{ stacks_tip_height: number; burn_block_height: number }>(`${HIRO_BASE}/v2/info`);
    checks.push({ name: "Hiro Stacks API", ok: info.stacks_tip_height > 0, detail: `stacks=${info.stacks_tip_height}, btc=${info.burn_block_height}` });
  } catch (e: unknown) {
    checks.push({ name: "Hiro Stacks API", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 5. sBTC registry: the current signer set, which gives the signers' address
  {
    const set = parseSignerSet(await arbiterReserveIo.callRead(RESERVE_REGISTRY, "get-current-signer-data"));
    checks.push({ name: "sBTC Registry Contract", ok: !("why" in set), detail: "why" in set ? set.why : `${set.keys.length} signers, ${set.threshold} must sign` });
  }

  // 6. sBTC supply, as an (ok uint) from the token contract
  {
    const supply = parseSupply(await arbiterReserveIo.callRead(RESERVE_TOKEN, "get-total-supply"));
    checks.push({ name: "sBTC Supply Contract", ok: !("why" in supply), detail: "why" in supply ? supply.why : `${reserveAmount(supply.sbtc)} sBTC in circulation` });
  }

  // 7. Mempool.space (BTC reserve balance)
  try {
    await fetchJson<{ fastestFee: number }>(`${MEMPOOL_BASE}/v1/fees/recommended`);
    checks.push({ name: "mempool.space", ok: true, detail: "reachable" });
  } catch (e: unknown) {
    checks.push({ name: "mempool.space", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 8. The signers' address derivation, on sBTC's own test key set (the bech32m encoder included)
  {
    const selfTest = reserveSelfTest();
    checks.push({ name: "Signer address self-test", ok: selfTest === null, detail: selfTest ?? `sBTC's test key set gives ${RESERVE_SELF_TEST.address}, as sBTC does` });
  }

  const allOk = checks.every(c => c.ok);
  const noneOk = checks.every(c => !c.ok);

  const result: DoctorResult = {
    status: noneOk ? "error" : allOk ? "ok" : "degraded",
    checks,
    message: allOk
      ? "All 8 checks passed (7 data sources + the signer address self-test). Arbiter ready."
      : noneOk
        ? "All checks failed. Check network connectivity."
        : `Some checks degraded: ${checks.filter(c => !c.ok).map(c => c.name).join(", ")}`,
  };

  console.log(JSON.stringify(result, null, 2));
  process.exit(allOk ? 0 : noneOk ? 3 : 1);
}

async function runArbiter(opts: { wallet: string; pool: string }): Promise<void> {
  const wallet = opts.wallet;
  const poolId = opts.pool;

  if (!/^SP[A-Z0-9]{30,}$/.test(wallet)) {
    console.log(JSON.stringify({
      status: "error",
      decision: "DEGRADED",
      reason: "Invalid wallet address. Must be a Stacks mainnet address (SP...).",
      signals: { bin_guardian: { color: "ERROR" }, sbtc_reserve: { color: "ERROR" } },
      blockers: ["invalid_wallet"],
      retry_after: null,
      pool_id: poolId,
      wallet,
      timestamp: new Date().toISOString(),
      error: "INVALID_WALLET",
    }, null, 2));
    process.exit(1);
    return;
  }

  const result = await evaluateArbiter(wallet, poolId);
  console.log(JSON.stringify(result, null, 2));

  if (result.decision === "DEGRADED") process.exit(3);
  if (result.decision === "BLOCKED") process.exit(1);
  process.exit(0);
}

/**
 * Both signals and the verdict, for a wallet already checked to be a mainnet address. `deps.reserve` is passed
 * in only by tests, so the position read can be exercised on its own.
 */
export async function evaluateArbiter(
  wallet: string,
  poolId: string,
  deps: { reserve?: () => Promise<ReserveSignal> } = {},
): Promise<ArbiterResult> {
  // Fetch both signals in parallel
  const [binSignal, reserveSignal] = await Promise.all([
    fetchBinGuardianSignal(wallet, poolId),
    (deps.reserve ?? fetchReserveSignal)(),
  ]);

  // Run decision gate
  const { decision, reason, blockers, retryAfter } = arbiterDecision(binSignal, reserveSignal);

  // Determine overall status
  const errorCount = [binSignal.color, reserveSignal.color].filter(c => c === "ERROR").length;
  const status: ArbiterResult["status"] = errorCount > 0 ? "degraded" : "ok";

  return {
    status,
    decision,
    reason,
    signals: {
      bin_guardian: binSignal,
      sbtc_reserve: reserveSignal,
    },
    blockers,
    retry_after: retryAfter,
    pool_id: poolId,
    wallet,
    timestamp: new Date().toISOString(),
    error: null,
  };
}

// ── CLI ────────────────────────────────────────────────────────────────────────

const program = new Command();

program
  .name("hodlmm-rebalance-arbiter")
  .description("Decision gate for HODLMM LP rebalancing: consumes bin drift and sBTC reserve signals")
  .version("1.0.0");

program
  .command("doctor")
  .description("Verify all data sources are reachable")
  .action(runDoctor);

program
  .command("install-packs")
  .description("No additional packs required")
  .action(() => {
    console.log(JSON.stringify({
      status: "ok",
      message: "No packs required. Uses native fetch for Bitflow, Hiro, and mempool.space APIs, and the suite's tiny-secp256k1 to derive the sBTC signers' address.",
    }));
  });

program
  .command("run")
  .description("Evaluate both signals and output rebalance decision")
  .requiredOption("--wallet <address>", "Stacks mainnet wallet address (SP...)")
  .option("--pool <id>", "HODLMM pool ID", "dlmm_1")
  .action(runArbiter);

if (import.meta.main) {
  program.parseAsync(process.argv).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : "Unknown error";
    console.error(JSON.stringify({ error: msg }));
    process.exit(3);
  });
}
