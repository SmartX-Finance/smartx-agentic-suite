#!/usr/bin/env bun
/**
 * hodlmm-move-liquidity: plan the move of idle HODLMM liquidity back into earning range.
 *
 * When the active bin drifts away from a position, `plan` sizes a move of the whole
 * position into the bins beside the price and prints it as ONE unsigned transaction
 * (`move-liquidity-multi`, deny mode) for the wallet holder to check and sign in their
 * own wallet. This file never signs, never broadcasts, and holds no key or other wallet
 * secret.
 *
 * Commands:
 *   doctor: check the APIs, and an address's STX balance when one is given
 *   scan: show positions and in-range status across pools
 *   plan: the unsigned move (move-plan.ts)
 *   install-packs, no-op
 *
 * Earlier versions also had `run` and `auto`, which signed and broadcast the move with the
 * local wallet of whoever ran them. Both were removed on 8 December 2026.
 */

import { Command } from "commander";
import { MoveBlocked, moveInstruction, planMove, type ReadOnly } from "./move-plan.ts";

// ─── Constants ────────────────────────────────────────────────────────────────

const BITFLOW_QUOTES = "https://bff.bitflowapis.finance/api/quotes/v1";
const BITFLOW_APP = "https://bff.bitflowapis.finance/api/app/v1";
// `HIRO_API` wins when set, so a runner that points skills at a keyed proxy spends that budget.
const HIRO_API = stacksApi(process.env.HIRO_API || "https://api.mainnet.hiro.so");
const FETCH_TIMEOUT = 30_000;

/**
 * The address Stacks reads go to, checked. It decides what the chain is said to hold, so it must be one nobody on the
 * way can rewrite: https, or plain http to this same machine (how a runner puts an authenticated hop in front of
 * Hiro). Anything else stops the skill before it reads. An address carrying a name, a query or a fragment is refused
 * too: paths are added to its end.
 */
function stacksApi(address: string): string {
  let url: URL | null = null;
  try {
    url = new URL(address);
  } catch {
    // Said below, with every other address this refuses.
  }
  const local = !!url && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && local)) || url.href !== url.origin + url.pathname) {
    throw new Error("HIRO_API must be an https address, or http on this machine (127.0.0.1), with no name, query or fragment in it. Unset it to use Hiro's public one.");
  }
  return url.href.replace(/\/+$/, "");
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface PoolMeta {
  pool_id: string;
  token_x: string;
  token_y: string;
  token_x_symbol: string;
  token_y_symbol: string;
  token_x_decimals: number;
  token_y_decimals: number;
  active_bin: number;
  bin_step: number;
}

interface UserBin {
  bin_id: number;
  liquidity: string;
  reserve_x: string;
  reserve_y: string;
  price: string;
}

interface BinData {
  bin_id: number;
  reserve_x: string;
  reserve_y: string;
  price: string;
  liquidity: string;
}

interface PositionHealth {
  pool_id: string;
  pair: string;
  active_bin: number;
  user_bins: number[];
  user_bin_min: number;
  user_bin_max: number;
  in_range: boolean;
  drift: number;
  total_x: string;
  total_y: string;
  total_dlp: string;
}

// ─── Output helper ────────────────────────────────────────────────────────────

function out(status: string, action: string, data: unknown, error: string | null = null): void {
  console.log(JSON.stringify({ status, action, data, error }));
}

function log(...args: unknown[]): void {
  process.stderr.write(`[move-liquidity] ${args.join(" ")}\n`);
}

// ─── Fetch helper ─────────────────────────────────────────────────────────────

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Bitflow API reads ────────────────────────────────────────────────────────

async function fetchPools(): Promise<PoolMeta[]> {
  const raw = await fetchJson<{ data?: unknown[]; results?: unknown[]; pools?: unknown[]; [k: string]: unknown }>(
    `${BITFLOW_APP}/pools?amm_type=dlmm`
  );
  const list = (raw.data ?? raw.results ?? raw.pools ?? (Array.isArray(raw) ? raw : [])) as Record<string, unknown>[];
  // Bitflow App API migrated snake_case → camelCase on Apr 2026. Read both shapes so the
  // skill survives either response format. Restores fallbacks removed in d83755a.
  return list.map((p) => {
    const tokens = (p.tokens ?? {}) as Record<string, Record<string, unknown>>;
    const xToken = tokens.tokenX ?? {};
    const yToken = tokens.tokenY ?? {};
    return {
      pool_id: String(p.pool_id ?? p.poolId ?? ""),
      token_x: String(p.token_x ?? xToken.contract ?? ""),
      token_y: String(p.token_y ?? yToken.contract ?? ""),
      token_x_symbol: String(p.token_x_symbol ?? xToken.symbol ?? "?"),
      token_y_symbol: String(p.token_y_symbol ?? yToken.symbol ?? "?"),
      token_x_decimals: Number(p.token_x_decimals ?? xToken.decimals ?? 8),
      token_y_decimals: Number(p.token_y_decimals ?? yToken.decimals ?? 6),
      active_bin: Number(p.active_bin ?? p.activeBin ?? 0),
      bin_step: Number(p.bin_step ?? p.binStep ?? 0),
    };
  });
}

async function fetchPoolBins(poolId: string): Promise<{ active_bin_id: number; bins: BinData[] }> {
  const raw = await fetchJson<Record<string, unknown>>(`${BITFLOW_QUOTES}/bins/${poolId}`);
  // Bitflow Quotes API uses snake_case fields. No camelCase fallbacks.
  const activeBin = Number(raw.active_bin_id ?? 0);
  const bins = ((raw.bins ?? []) as Record<string, unknown>[]).map((b) => ({
    bin_id: Number(b.bin_id),
    reserve_x: String(b.reserve_x ?? "0"),
    reserve_y: String(b.reserve_y ?? "0"),
    price: String(b.price ?? "0"),
    liquidity: String(b.liquidity ?? "0"),
  }));
  return { active_bin_id: activeBin, bins };
}

async function fetchUserPositions(poolId: string, wallet: string): Promise<UserBin[]> {
  const raw = await fetchJson<Record<string, unknown>>(
    `${BITFLOW_APP}/users/${wallet}/positions/${poolId}/bins`
  );
  // API migrated userLiquidity/reserveX/reserveY to camelCase: read both.
  const bins = (raw.bins ?? []) as Record<string, unknown>[];
  return bins
    .filter((b) => {
      const liq = BigInt(String(b.user_liquidity ?? b.userLiquidity ?? b.liquidity ?? "0"));
      return liq > 0n;
    })
    .map((b) => ({
      bin_id: Number(b.bin_id ?? b.binId),
      liquidity: String(b.user_liquidity ?? b.userLiquidity ?? b.liquidity ?? "0"),
      reserve_x: String(b.reserve_x ?? b.reserveX ?? "0"),
      reserve_y: String(b.reserve_y ?? b.reserveY ?? "0"),
      price: String(b.price ?? "0"),
    }));
}

async function fetchStxBalance(wallet: string): Promise<number> {
  const data = await fetchJson<Record<string, string>>(
    `${HIRO_API}/extended/v1/address/${wallet}/stx`
  );
  return Number(BigInt(data?.balance ?? "0")) / 1e6;
}

// ─── Position assessment ──────────────────────────────────────────────────────

function assessPosition(pool: PoolMeta, userBins: UserBin[], activeBin: number, poolBins?: BinData[]): PositionHealth {
  const ids = userBins.map((b) => b.bin_id).sort((a, b) => a - b);
  const inRange = ids.length > 0 && activeBin >= ids[0] && activeBin <= ids[ids.length - 1];
  const center = ids.length > 0 ? Math.round((ids[0] + ids[ids.length - 1]) / 2) : activeBin;
  const drift = Math.abs(activeBin - center);

  // Build a map of pool-level bin data for reserve estimation
  const poolBinMap = new Map((poolBins ?? []).map((b) => [b.bin_id, b]));

  let totalX = 0n;
  let totalY = 0n;
  let totalDlp = 0n;
  for (const b of userBins) {
    const dlp = BigInt(b.liquidity);
    totalDlp += dlp;

    // If user position has reserve data, use it; otherwise estimate from pool bins
    const rx = BigInt(b.reserve_x || "0");
    const ry = BigInt(b.reserve_y || "0");
    if (rx > 0n || ry > 0n) {
      totalX += rx;
      totalY += ry;
    } else {
      // Estimate: user_share = user_dlp / pool_dlp * pool_reserves
      const pb = poolBinMap.get(b.bin_id);
      if (pb && dlp > 0n) {
        const poolDlp = BigInt(pb.liquidity || "1");
        if (poolDlp > 0n) {
          totalX += (dlp * BigInt(pb.reserve_x)) / poolDlp;
          totalY += (dlp * BigInt(pb.reserve_y)) / poolDlp;
        }
      }
    }
  }

  return {
    pool_id: pool.pool_id,
    pair: `${pool.token_x_symbol}/${pool.token_y_symbol}`,
    active_bin: activeBin,
    user_bins: ids,
    user_bin_min: ids[0] ?? 0,
    user_bin_max: ids[ids.length - 1] ?? 0,
    in_range: inRange,
    drift,
    total_x: totalX.toString(),
    total_y: totalY.toString(),
    total_dlp: totalDlp.toString(),
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const program = new Command();
program.name("hodlmm-move-liquidity").description("HODLMM Move-Liquidity: scan positions and plan an unsigned move");

// ── doctor ────────────────────────────────────────────────────────────────────

program
  .command("doctor")
  .description("Check API access, and an address's STX balance when --wallet is given")
  .option("--wallet <address>", "STX address whose balance to read (an address, nothing secret)")
  .action(async (opts) => {
    const checks: Record<string, { ok: boolean; detail: string }> = {};

    try {
      const pools = await fetchPools();
      checks.bitflow_pools = { ok: pools.length > 0, detail: `${pools.length} HODLMM pools found` };
    } catch (e: unknown) {
      checks.bitflow_pools = { ok: false, detail: (e as Error).message };
    }

    try {
      const data = await fetchJson<Record<string, unknown>>(`${BITFLOW_QUOTES}/bins/dlmm_1`);
      checks.bitflow_bins = { ok: !!data.active_bin_id, detail: `active_bin=${data.active_bin_id}` };
    } catch (e: unknown) {
      checks.bitflow_bins = { ok: false, detail: (e as Error).message };
    }

    try {
      const info = await fetchJson<Record<string, unknown>>(`${HIRO_API}/v2/info`);
      checks.hiro_api = { ok: !!info.stacks_tip_height, detail: `tip=${info.stacks_tip_height}` };
    } catch (e: unknown) {
      checks.hiro_api = { ok: false, detail: (e as Error).message };
    }

    if (opts.wallet) {
      try {
        const bal = await fetchStxBalance(opts.wallet);
        checks.stx_balance = { ok: bal > 0, detail: `${bal.toFixed(2)} STX` };
      } catch (e: unknown) {
        checks.stx_balance = { ok: false, detail: (e as Error).message };
      }
    }

    try {
      await import("@stacks/transactions" as string);
      checks.stacks_tx_lib = { ok: true, detail: "available" };
    } catch {
      checks.stacks_tx_lib = { ok: false, detail: "@stacks/transactions not installed" };
    }

    const allOk = Object.values(checks).every((c) => c.ok);
    out(allOk ? "success" : "degraded", "doctor", { checks });
  });

// ── scan ──────────────────────────────────────────────────────────────────────

program
  .command("scan")
  .description("Show position health across all HODLMM pools")
  .requiredOption("--wallet <address>", "STX address")
  .action(async (opts) => {
    try {
      const pools = await fetchPools();
      const positions: PositionHealth[] = [];

      for (const pool of pools) {
        try {
          const [userBins, binsData] = await Promise.all([
            fetchUserPositions(pool.pool_id, opts.wallet),
            fetchPoolBins(pool.pool_id),
          ]);
          if (userBins.length === 0) continue;
          const activeBin = binsData.active_bin_id || pool.active_bin;
          positions.push(assessPosition(pool, userBins, activeBin, binsData.bins));
        } catch {
          log(`Skipping ${pool.pool_id}: no position or API error`);
        }
      }

      const needsMove = positions.filter((p) => !p.in_range);
      out("success", "scan", {
        wallet: opts.wallet,
        pools_scanned: pools.length,
        positions_found: positions.length,
        out_of_range: needsMove.length,
        positions,
      });
    } catch (e: unknown) {
      out("error", "scan", null, (e as Error).message);
    }
  });

// ── plan ─────────────────────────────────────────────────────────────────────

/** A read-only call through Hiro, for the plan. */
const hiroRead: ReadOnly = async (contract, fn, args) => {
  const [address, name] = contract.split(".") as [string, string];
  return fetchJson<{ okay: boolean; result?: string }>(`${HIRO_API}/v2/contracts/call-read/${address}/${name}/${fn}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sender: address, arguments: args }),
  });
};

program
  .command("plan")
  .description("Size a move of the whole position back beside the active bin from the pool contract and print it unsigned; never signs or broadcasts")
  .requiredOption("--wallet <address>", "STX address")
  .requiredOption("--pool-id <id>", "Pool ID (e.g. dlmm_3)")
  .action(async (opts) => {
    try {
      if (!/^S[PM][0-9A-HJKMNP-TV-Z]{38,39}$/.test(String(opts.wallet))) {
        out("blocked", "plan", null, "--wallet must be a Stacks mainnet address");
        return;
      }
      const plan = await planMove(hiroRead, String(opts.poolId), opts.wallet);
      const instruction = moveInstruction(opts.wallet, plan);
      const toBins = [...new Set(plan.legs.map((l) => l.to))].sort((a, b) => a - b);
      out("success", "plan", {
        wallet: opts.wallet,
        pool_id: String(opts.poolId),
        pool_contract: plan.facts.pool,
        token_x: plan.facts.xToken,
        token_y: plan.facts.yToken,
        bin_step: Number(plan.facts.binStep),
        active_bin: plan.facts.activeBin,
        side: plan.side,
        from_bins: [...plan.held.keys()].sort((a, b) => a - b),
        to_bins: toBins,
        shares_moved: plan.legs.reduce((s, l) => s + l.amount, 0n).toString(),
        legs: plan.legs.map((l) => ({ from: l.from, to: l.to, amount: l.amount.toString(), expected_dlp: l.dlp.toString(), min_dlp: l.minDlp.toString() })),
        sized_from: "dlmm-core get-pool-by-id for the pool itself, pool contract (get-pool-for-add, get-user-bins, get-balance, get-bin-balances) and dlmm-core get-bin-price",
        safety: {
          post_condition_mode: "deny",
          note: "Nothing but the pool shares moved can leave the wallet; no coin moves at all. Liquidity fees are capped at 0 because nothing moves into the active bin.",
        },
        instructions: [instruction],
      });
    } catch (e: unknown) {
      if (e instanceof MoveBlocked) {
        out("blocked", "plan", { code: e.code, next: e.next }, e.message);
        return;
      }
      out("error", "plan", null, (e as Error).message);
    }
  });

// ── install-packs ─────────────────────────────────────────────────────────────

program
  .command("install-packs")
  .description("Install dependency packs (none required)")
  .action(async () => {
    out("success", "install-packs", { installed: [], note: "No external packs required." });
  });

// ─── Entry ────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  program.parse(process.argv);
}
