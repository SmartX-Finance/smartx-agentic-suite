#!/usr/bin/env bun
/**
 * hodlmm-rebalance-arbiter: Decision gate for HODLMM LP rebalancing.
 *
 * Consumes 2 independent signals:
 *   1. hodlmm-bin-guardian    → Is a rebalance needed? (bin drift, volume, slippage)
 *   2. sbtc-proof-of-reserve  → Is the sBTC peg healthy? (on-chain reserve ratio)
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

import { Command } from "commander";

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

// sBTC reserve thresholds
const SBTC_GREEN_RATIO = 0.999;
const SBTC_YELLOW_RATIO = 0.995;
const SBTC_DECIMALS = 8;

// sBTC contracts
const SBTC_CONTRACT = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";
const SBTC_REGISTRY = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4";
const SBTC_REGISTRY_NAME = "sbtc-registry";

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

interface ReserveSignal {
  color: SignalColor;
  reserve_ratio: number | null;
  score: number;
  hodlmm_signal: string;
  sbtc_circulating: number | null;
  btc_reserve: number | null;
  signer_address: string | null;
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
 * list is "No HODLMM position found ... Deploy liquidity first": a holder whose read timed out was told to deploy
 * liquidity they already have.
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

// ── Signal 2: sBTC Reserve (inline) ────────────────────────────────────────────

async function fetchReserveSignal(): Promise<ReserveSignal> {
  const errorSignal: ReserveSignal = {
    color: "ERROR",
    reserve_ratio: null,
    score: 0,
    hodlmm_signal: "DATA_UNAVAILABLE",
    sbtc_circulating: null,
    btc_reserve: null,
    signer_address: null,
    recommendation: "Cannot fetch reserve data, treat as RED.",
  };

  try {
    // We need tiny-secp256k1 for taproot derivation, but to keep this skill
    // self-contained without importing from sbtc-proof-of-reserve, we use
    // the simpler approach: fetch supply and use Bitflow ticker for peg ratio.

    // 1. Fetch sBTC supply
    const [addr, name] = SBTC_CONTRACT.split(".");
    const supplyRes = await fetchJson<{ okay: boolean; result: string }>(
      `${HIRO_BASE}/v2/contracts/call-read/${addr}/${name}/get-total-supply`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sender: addr, arguments: [] }) }
    );

    let sbtcSupply = 0;
    if (supplyRes.okay && supplyRes.result) {
      const hex = supplyRes.result.replace(/^0x/, "");
      if (hex.startsWith("01")) {
        sbtcSupply = Number(BigInt("0x" + hex.slice(2))) / 10 ** SBTC_DECIMALS;
      }
    }
    if (sbtcSupply === 0) {
      const meta = await fetchJson<{ total_supply?: string }>(
        `${HIRO_BASE}/metadata/v1/ft/${SBTC_CONTRACT}`
      );
      sbtcSupply = Number(BigInt(meta?.total_supply ?? "0")) / 10 ** SBTC_DECIMALS;
    }

    // 2. Fetch signer aggregate pubkey and derive P2TR address for BTC balance
    const pubkeyRes = await fetchJson<{ okay: boolean; result: string }>(
      `${HIRO_BASE}/v2/contracts/call-read/${SBTC_REGISTRY}/${SBTC_REGISTRY_NAME}/get-current-aggregate-pubkey`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sender: SBTC_REGISTRY, arguments: [] }) }
    );

    let signerAddress: string | null = null;
    let btcReserve = 0;

    if (pubkeyRes.okay && pubkeyRes.result) {
      // Import tiny-secp256k1 dynamically for taproot key tweak
      const ecc = await import("tiny-secp256k1");
      const { createHash } = await import("crypto");

      const hex = pubkeyRes.result.replace(/^0x/, "");
      const compressedPubkey = hex.slice(10);
      const xOnlyHex = compressedPubkey.slice(2);

      // BIP-341 tagged hash
      const tagHash = createHash("sha256").update("TapTweak").digest();
      const tweak = createHash("sha256").update(tagHash).update(tagHash).update(Buffer.from(xOnlyHex, "hex")).digest();
      const tweaked = ecc.xOnlyPointAddTweak(Buffer.from(xOnlyHex, "hex"), tweak);

      if (tweaked) {
        // Bech32m encode
        const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
        const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

        function polymod(values: number[]): number {
          let chk = 1;
          for (const v of values) {
            const b = chk >> 25;
            chk = ((chk & 0x1ffffff) << 5) ^ v;
            for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
          }
          return chk;
        }

        function hrpExpand(hrp: string): number[] {
          const ret: number[] = [];
          for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >> 5);
          ret.push(0);
          for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
          return ret;
        }

        function convertBits(data: Uint8Array, fromBits: number, toBits: number): number[] {
          let acc = 0, bits = 0;
          const result: number[] = [];
          const maxV = (1 << toBits) - 1;
          for (const value of data) {
            acc = (acc << fromBits) | value;
            bits += fromBits;
            while (bits >= toBits) { bits -= toBits; result.push((acc >> bits) & maxV); }
          }
          if (bits > 0) result.push((acc << (toBits - bits)) & maxV);
          return result;
        }

        const witnessData = [1, ...convertBits(tweaked.xOnlyPubkey, 8, 5)];
        const expanded = hrpExpand("bc").concat(witnessData).concat([0, 0, 0, 0, 0, 0]);
        const poly = polymod(expanded) ^ 0x2bc830a3;
        const checksum = Array.from({ length: 6 }, (_, i) => (poly >> (5 * (5 - i))) & 31);
        signerAddress = "bc1" + [...witnessData, ...checksum].map(d => CHARSET[d]).join("");

        // Fetch BTC balance
        const addrInfo = await fetchJson<{ chain_stats?: { funded_txo_sum: number; spent_txo_sum: number } }>(
          `${MEMPOOL_BASE}/address/${signerAddress}`
        );
        const funded = addrInfo?.chain_stats?.funded_txo_sum ?? 0;
        const spent = addrInfo?.chain_stats?.spent_txo_sum ?? 0;
        btcReserve = (funded - spent) / 1e8;
      }
    }

    // 3. Compute reserve ratio
    const reserveRatio = sbtcSupply > 0 && btcReserve > 0 ? btcReserve / sbtcSupply : 0;

    // 4. Derive signal color
    let color: SignalColor = "ERROR";
    let hodlmmSignal = "DATA_UNAVAILABLE";
    let recommendation = "Cannot compute reserve ratio.";

    if (reserveRatio > 0) {
      if (reserveRatio >= SBTC_GREEN_RATIO) {
        color = "GREEN";
        hodlmmSignal = "GREEN";
        recommendation = "sBTC fully backed. Safe for HODLMM operations.";
      } else if (reserveRatio >= SBTC_YELLOW_RATIO) {
        color = "YELLOW";
        hodlmmSignal = "YELLOW";
        recommendation = "sBTC reserve slightly below 1:1. Hold current positions, avoid new sBTC exposure.";
      } else {
        color = "RED";
        hodlmmSignal = "RED";
        recommendation = "sBTC under-collateralized. Do not rebalance into sBTC-paired pools.";
      }
    }

    // 5. Compute score (simplified from sbtc-proof-of-reserve)
    let score = 100;
    if (reserveRatio > 0 && reserveRatio < 1 / 1.05) score -= 30;
    else if (reserveRatio > 0 && reserveRatio < 1 / 1.002) score -= 15;

    return {
      color,
      reserve_ratio: reserveRatio > 0 ? parseFloat(reserveRatio.toFixed(6)) : null,
      score: Math.max(0, score),
      hodlmm_signal: hodlmmSignal,
      sbtc_circulating: sbtcSupply > 0 ? sbtcSupply : null,
      btc_reserve: btcReserve > 0 ? btcReserve : null,
      signer_address: signerAddress,
      recommendation,
    };
  } catch {
    return errorSignal;
  }
}

// ── Decision Gate ──────────────────────────────────────────────────────────────

function arbiterDecision(
  bin: BinGuardianSignal,
  reserve: ReserveSignal,
): { decision: ArbiterDecision; reason: string; blockers: string[]; retryAfter: string | null } {
  const blockers: string[] = [];

  // Any ERROR → DEGRADED, naming what could not be read so the person is never left guessing.
  if (bin.color === "ERROR") blockers.push(`bin_guardian: ${bin.raw_action}`);
  if (reserve.color === "ERROR") blockers.push("sbtc_reserve: data source unreachable");

  if (blockers.length > 0) {
    return {
      decision: "DEGRADED",
      reason: `Cannot make decision, ${blockers.length} signal(s) unavailable (${blockers.join("; ")}). Do not rebalance on this result. Fix data sources before retrying.`,
      blockers,
      retryAfter: null,
    };
  }

  // In range, or no position: nothing to rebalance.
  if (bin.in_range !== false) {
    return {
      decision: "IN_RANGE",
      reason: bin.in_range === null
        ? `No HODLMM position found for this wallet on pool ${bin.pool_id}. Deploy liquidity first.`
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

  // Rebalance needed: check sBTC reserve safety
  if (reserve.color === "RED") {
    const retryAt = new Date(Date.now() + 3600 * 1000).toISOString();
    blockers.push(`sbtc_reserve: RED, reserve ratio ${reserve.reserve_ratio?.toFixed(4) ?? "unknown"}, peg unhealthy`);
    return {
      decision: "BLOCKED",
      reason: `Rebalance needed but blocked, sBTC peg unhealthy (ratio: ${reserve.reserve_ratio?.toFixed(4) ?? "unknown"}). Moving capital during de-peg risks value loss. Earning zero fees in a safe position is better than rebalancing into instability.`,
      blockers,
      retryAfter: retryAt,
    };
  }

  if (reserve.color === "YELLOW") {
    return {
      decision: "REBALANCE",
      reason: `Bins out of range (active: ${bin.active_bin}, position: ${bin.user_bin_range?.min ?? "?"}-${bin.user_bin_range?.max ?? "?"}). sBTC reserve at YELLOW: acceptable risk. Safe to rebalance.`,
      blockers: [],
      retryAfter: null,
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

  // 5. Hiro Contract Reads (sBTC registry)
  try {
    const res = await fetchJson<{ okay: boolean }>(`${HIRO_BASE}/v2/contracts/call-read/${SBTC_REGISTRY}/${SBTC_REGISTRY_NAME}/get-current-aggregate-pubkey`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sender: SBTC_REGISTRY, arguments: [] }),
    });
    checks.push({ name: "sBTC Registry Contract", ok: res.okay, detail: res.okay ? "aggregate pubkey readable" : "call failed" });
  } catch (e: unknown) {
    checks.push({ name: "sBTC Registry Contract", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 6. sBTC Supply (Clarity contract read)
  try {
    const [addr, cname] = SBTC_CONTRACT.split(".");
    const res = await fetchJson<{ okay: boolean }>(`${HIRO_BASE}/v2/contracts/call-read/${addr}/${cname}/get-total-supply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sender: addr, arguments: [] }),
    });
    checks.push({ name: "sBTC Supply Contract", ok: res.okay, detail: res.okay ? "contract callable" : "call failed" });
  } catch (e: unknown) {
    checks.push({ name: "sBTC Supply Contract", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 7. Mempool.space (BTC reserve balance)
  try {
    await fetchJson<{ fastestFee: number }>(`${MEMPOOL_BASE}/v1/fees/recommended`);
    checks.push({ name: "mempool.space", ok: true, detail: "reachable" });
  } catch (e: unknown) {
    checks.push({ name: "mempool.space", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  // 8. Bech32m self-test (BIP-350 test vectors)
  try {
    const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

    function polymodTest(values: number[]): number {
      let chk = 1;
      for (const v of values) {
        const b = chk >> 25;
        chk = ((chk & 0x1ffffff) << 5) ^ v;
        for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
      }
      return chk;
    }

    function hrpExpandTest(hrp: string): number[] {
      const ret: number[] = [];
      for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >> 5);
      ret.push(0);
      for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
      return ret;
    }

    function convertBitsTest(data: Uint8Array, fromBits: number, toBits: number): number[] {
      let acc = 0, bits = 0;
      const result: number[] = [];
      const maxV = (1 << toBits) - 1;
      for (const value of data) {
        acc = (acc << fromBits) | value;
        bits += fromBits;
        while (bits >= toBits) { bits -= toBits; result.push((acc >> bits) & maxV); }
      }
      if (bits > 0) result.push((acc << (toBits - bits)) & maxV);
      return result;
    }

    function bech32mEncodeTest(hrp: string, witnessVersion: number, program: Uint8Array): string {
      const witnessData = [witnessVersion, ...convertBitsTest(program, 8, 5)];
      const expanded = hrpExpandTest(hrp).concat(witnessData).concat([0, 0, 0, 0, 0, 0]);
      const poly = polymodTest(expanded) ^ 0x2bc830a3;
      const checksum = Array.from({ length: 6 }, (_, i) => (poly >> (5 * (5 - i))) & 31);
      return hrp + "1" + [...witnessData, ...checksum].map(d => CHARSET[d]).join("");
    }

    // BIP-350 test vectors: https://github.com/bitcoin/bips/blob/master/bip-0350.mediawiki
    const vectors: { programHex: string; witnessVersion: number; hrp: string; expected: string }[] = [
      { hrp: "bc", witnessVersion: 1, programHex: "751e76e8199196d454941c45d1b3a323f1433bd6751e76e8199196d454941c45d1b3a323f1433bd6", expected: "bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y" },
      { hrp: "bc", witnessVersion: 1, programHex: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", expected: "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0" },
      { hrp: "tb", witnessVersion: 1, programHex: "000000c4a5cad46221b2a187905e5266362b99d5e91c6ce24d165dab93e86433", expected: "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c" },
      { hrp: "bc", witnessVersion: 16, programHex: "751e", expected: "bc1sw50qgdz25j" },
      { hrp: "bc", witnessVersion: 2, programHex: "751e76e8199196d454941c45d1b3a323", expected: "bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs" },
    ];

    let passed = 0;
    for (const v of vectors) {
      const program = new Uint8Array(Buffer.from(v.programHex, "hex"));
      const result = bech32mEncodeTest(v.hrp, v.witnessVersion, program);
      if (result.toLowerCase() === v.expected.toLowerCase()) passed++;
    }

    checks.push({
      name: "Bech32m self-test",
      ok: passed === vectors.length,
      detail: `${passed}/${vectors.length} BIP-350 test vectors passed`,
    });
  } catch (e: unknown) {
    checks.push({ name: "Bech32m self-test", ok: false, detail: e instanceof Error ? e.message : String(e) });
  }

  const allOk = checks.every(c => c.ok);
  const noneOk = checks.every(c => !c.ok);

  const result: DoctorResult = {
    status: noneOk ? "error" : allOk ? "ok" : "degraded",
    checks,
    message: allOk
      ? "All 8 checks passed (7 data sources + bech32m self-test). Arbiter ready."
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
      message: "No packs required. Uses native fetch for Bitflow, Hiro, and mempool.space APIs.",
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
