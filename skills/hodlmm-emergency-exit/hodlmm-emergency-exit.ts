#!/usr/bin/env bun
/**
 * HODLMM Emergency Exit
 * Autonomous capital protection for HODLMM LP positions.
 *
 * Decision pipeline:
 *   1. Run sBTC Proof-of-Reserve audit (sbtc-proof-of-reserve)
 *   2. Check HODLMM bin position status (bin range + slippage)
 *   3. Evaluate exit conditions against safety thresholds
 *   4. Output: HOLD / WARN / EXIT with MCP withdrawal commands
 *
 * Composability:
 *   import { evaluateExit } from "../hodlmm-emergency-exit/hodlmm-emergency-exit.ts"
 *   const result = await evaluateExit({ wallet: "SP...", poolId: "dlmm_1" })
 *
 * CLI:
 *   bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts doctor
 *   bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts run --wallet <STX_ADDRESS>
 *   bun run hodlmm-emergency-exit/hodlmm-emergency-exit.ts run --wallet <STX_ADDRESS> --confirm
 *
 * Mainnet only. Write-capable (withdrawal). Requires wallet for execution.
 */

import { Command }   from "commander";
import { readFileSync, writeFileSync } from "fs";
import { join }       from "path";
import { homedir }    from "os";
import { runAudit, type AuditResult, type HodlmmSignal } from "../sbtc-proof-of-reserve/sbtc-proof-of-reserve.ts";

// ── Mainnet API endpoints ───────────────────────────────────────────────────
const BITFLOW_HODLMM_API = "https://bff.bitflowapis.finance";
const HIRO_API            = "https://api.mainnet.hiro.so";

// ── Safety constants ────────────────────────────────────────────────────────
const DEFAULT_POOL_ID        = "dlmm_1";                    // sBTC-USDCx
const EXIT_COOLDOWN_MS       = 30 * 60 * 1000;              // 30 min between exits
const OUT_OF_RANGE_GRACE_H   = 2;                            // hours before out-of-range triggers exit
const FETCH_TIMEOUT_MS       = 30_000;
const STX_ADDRESS_RE         = /^SP[0-9A-Z]{38,39}$/;

// ── State file ──────────────────────────────────────────────────────────────
// HOME first, as the bin guardian does: Bun fixes `homedir()` at start, so a test could not move it.
const STATE_FILE = join(process.env.HOME ?? homedir(), ".hodlmm-emergency-exit-state.json");

interface ExitState {
  last_exit_at:        string | null;
  last_exit_reason:    string | null;
  last_exit_pool:      string | null;
  /**
   * When each wallet's bins in each pool were first seen out of range: an ISO time keyed "<wallet>/<pool id>". One
   * time for every wallet and pool made a second pool read "out of range for 3.0h" on its first look, and a
   * withdrawal was prepared. Files written before that hold a bare string or null here: read as no time for any pair.
   */
  out_of_range_since:  Record<string, string>;
  total_exits:         number;
}

function readState(): ExitState {
  const fresh = (): ExitState => ({
    last_exit_at: null, last_exit_reason: null,
    last_exit_pool: null, out_of_range_since: {},
    total_exits: 0,
  });
  try {
    const kept: unknown = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    // A file that parses to something other than an object (null, a number, a list) is no state at all.
    return typeof kept === "object" && kept !== null && !Array.isArray(kept) ? kept as ExitState : fresh();
  } catch {
    return fresh();
  }
}

/** The key one wallet's position in one pool is tracked under. */
const pairKey = (wallet: string, poolId: string) => `${wallet}/${poolId}`;

/** The times kept, as a record. Anything else (an older file's bare string, null, a list) is no time for any pair. */
function outOfRangeTimes(state: ExitState): Record<string, unknown> {
  const kept: unknown = state.out_of_range_since;
  return typeof kept === "object" && kept !== null && !Array.isArray(kept) ? kept as Record<string, unknown> : {};
}

/**
 * When this pair was first seen out of range, in milliseconds, or null. A time that does not parse, is not a string,
 * or lies in the future is no time: it is never read as hours out of range, so it can never ripen into an exit.
 */
function outOfRangeSince(state: ExitState, key: string): number | null {
  const times = outOfRangeTimes(state);
  const raw = Object.prototype.hasOwnProperty.call(times, key) ? times[key] : undefined;
  if (typeof raw !== "string") return null;
  const at = new Date(raw).getTime();
  return Number.isFinite(at) && at <= Date.now() ? at : null;
}

/** Sets this pair's time, or clears it with null. Every other pair's time is left as it was. */
function setOutOfRangeSince(state: ExitState, key: string, iso: string | null): void {
  const times: Record<string, string> = {};
  for (const [k, v] of Object.entries(outOfRangeTimes(state))) if (typeof v === "string") times[k] = v;
  if (iso === null) delete times[key];
  else times[key] = iso;
  state.out_of_range_since = times;
}

function writeState(state: ExitState): void {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ── Types ───────────────────────────────────────────────────────────────────
/** ERROR: nothing could be evaluated, so nothing is decided and nothing is built. */
type ExitDecision = "HOLD" | "WARN" | "EXIT" | "ERROR";

interface McpCommand {
  step:        number;
  tool:        string;
  description: string;
  params:      Record<string, unknown>;
}

interface BinInfo {
  bin_id:          number;
  user_liquidity:  number;
}

interface PoolInfo {
  pool_id:         string;
  active_bin_id:   number;
  // Each figure is null when the pool list did not carry it as a number: never a stand-in 0 or a guessed decimals.
  token_x_price:   number | null;
  token_x_decimals: number | null;
  token_y_decimals: number | null;
  volume_24h_usd:  number | null;
  liquidity_usd:   number | null;
  apr_24h:         number | null;
}

interface PositionCheck {
  has_position:    boolean;
  in_range:        boolean | null;
  active_bin:      number;
  user_bins:       number[];
  user_bin_count:  number;
}

interface ExitResult {
  status:         "success" | "blocked" | "error";
  decision:       ExitDecision;
  action:         string;
  data: {
    reserve_audit:     AuditResult | null;
    position_check:    PositionCheck | null;
    exit_reason:       string | null;
    refusal_reasons:   string[];
    mcp_commands:      McpCommand[];
    cooldown_ok:       boolean;
    cooldown_remaining_min: number;
    /** The network fee rate Hiro gave, in microSTX per byte, or null when it could not be read. */
    gas_fee_rate_ustx_per_byte: number | null;
    /** Always null: a rate is not a total, and the total is set when the transaction is built. */
    gas_estimated_stx: null;
    /** The fee said in words: the rate read, or that it could not be read. */
    gas_note:          string;
    pool_id:           string;
    wallet:            string;
    confirm_required:  boolean;
    out_of_range_hours: number | null;
  };
  error:          string | null;
}

// ── Fetch helpers ───────────────────────────────────────────────────────────
/** The response, asking once more on a 429. Throws when the network fails or the timeout passes. */
async function fetchResponse(url: string, opts: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: controller.signal,
      headers: { "User-Agent": "bff-skills/hodlmm-emergency-exit", ...(opts.headers ?? {}) },
    });
    if (res.status !== 429) return res;
    await new Promise(r => setTimeout(r, 1000));
    return await fetch(url, {
      ...opts,
      headers: { "User-Agent": "bff-skills/hodlmm-emergency-exit", ...(opts.headers ?? {}) },
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJson<T>(url: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetchResponse(url, opts);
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

// ── Data fetchers ───────────────────────────────────────────────────────────
export async function fetchPoolInfo(poolId: string): Promise<PoolInfo> {
  interface TokenInfo { symbol?: unknown; decimals?: unknown; priceUsd?: unknown }
  interface PoolEntry {
    poolId: string;
    activeBinId?: number;
    // Live (7 December 2026): an object, `{tokenX, tokenY}`. An older list form is read too.
    tokens?: { tokenX?: TokenInfo; tokenY?: TokenInfo } | TokenInfo[] | null;
    tvlUsd?: unknown;
    volumeUsd1d?: unknown;
    apr24h?: unknown;
  }
  interface PoolResponse { data?: PoolEntry[] }

  const resp = await fetchJson<PoolResponse>(`${BITFLOW_HODLMM_API}/api/app/v1/pools`);
  const pools = resp.data ?? [];
  const pool = pools.find(p => p.poolId === poolId);
  if (!pool) throw new Error(`Pool ${poolId} not found in ${pools.length} pools`);

  // Fetch active bin from quotes API for accuracy
  interface BinsResponse { active_bin_id?: unknown }
  const binsData = await fetchJson<BinsResponse>(`${BITFLOW_HODLMM_API}/api/quotes/v1/bins/${poolId}`);
  // Every range verdict depends on this. It used to fall back to bin 0, which put every holder out of range.
  const activeBinId = binIdOf(binsData.active_bin_id) ?? binIdOf(pool.activeBinId);
  if (activeBinId === null) {
    throw new Error(`could not read the active bin of ${poolId}, so whether a position is in range is unknown`);
  }

  const tokens = pool.tokens;
  const tokenX = Array.isArray(tokens) ? tokens[0] : tokens?.tokenX;
  const tokenY = Array.isArray(tokens) ? tokens[1] : tokens?.tokenY;

  return {
    pool_id:          poolId,
    active_bin_id:    activeBinId,
    token_x_price:    positiveNumber(tokenX?.priceUsd),
    token_x_decimals: decimalsOf(tokenX?.decimals),
    token_y_decimals: decimalsOf(tokenY?.decimals),
    volume_24h_usd:   finiteNumber(pool.volumeUsd1d),
    liquidity_usd:    finiteNumber(pool.tvlUsd),
    apr_24h:          finiteNumber(pool.apr24h),
  };
}

/** A number as sent, or null. A string, NaN or a missing field is not read, so it is never a figure. */
function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function positiveNumber(v: unknown): number | null {
  const n = finiteNumber(v);
  return n !== null && n > 0 ? n : null;
}
function decimalsOf(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 18 ? v : null;
}

/** The pool line the doctor prints: each figure as read, or "not read". */
export function describePool(pool: PoolInfo): string {
  const tvl = pool.liquidity_usd === null ? "TVL not read" : `TVL=$${pool.liquidity_usd.toFixed(0)}`;
  const apr = pool.apr_24h === null ? "APR not read" : `APR=${pool.apr_24h.toFixed(1)}%`;
  return `${pool.pool_id} active_bin=${pool.active_bin_id}, ${tvl}, ${apr}`;
}

/**
 * The bins this wallet holds liquidity in. An empty list ONLY when the read worked and found nothing: the
 * endpoint's own 404 saying the wallet has no bins here, or bins that all read zero.
 *
 * Every other answer throws, so the caller reports that the position could not be read. A failed read used to
 * return an empty list, and an empty list is "No HODLMM position found" and HOLD: a holder whose read timed out
 * was told they hold nothing, with a calm verdict.
 */
async function fetchUserBins(wallet: string, poolId: string): Promise<BinInfo[]> {
  const unread = (why: string) => new Error(`could not read this wallet's position in ${poolId}: ${why}`);

  let res: Response;
  try {
    res = await fetchResponse(`${BITFLOW_HODLMM_API}/api/app/v1/users/${wallet}/positions/${poolId}/bins`);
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
  const nested = typeof d.positions === "object" && d.positions !== null ? (d.positions as Record<string, unknown>).bins : undefined;
  const raw = [d.bins, d.position_bins, nested, d.data].find(Array.isArray) as unknown[] | undefined;
  if (!raw) throw unread("the positions endpoint answered in a shape this skill does not recognise");

  const bins = raw.map((b) => {
    const r = typeof b === "object" && b !== null ? b as Record<string, unknown> : {};
    // Both spellings: the live endpoint sends `userLiquidity`, and reading only the old name read every bin as zero.
    const v = r.userLiquidity ?? r.user_liquidity;
    const liquidity = typeof v === "number" ? v
      : typeof v === "string" && v.trim() !== "" ? Number(v)
      : NaN;
    return { id: binIdOf(r.bin_id), liquidity: Number.isFinite(liquidity) ? liquidity : null };
  });
  // Live data carries a figure on every bin, zero included, so a bin without one is a renamed or reshaped field.
  if (bins.some((b) => b.liquidity === null)) throw unread("a bin carried no liquidity figure this skill can read");
  // No holding is below zero. Filtered as "not above zero" it read as an empty bin, and a wallet as holding nothing.
  if (bins.some((b) => (b.liquidity as number) < 0)) throw unread("a bin carried a negative liquidity figure, which no holding can have");
  const held = bins.filter((b) => (b.liquidity as number) > 0);
  if (held.some((b) => b.id === null)) throw unread("a bin holding liquidity carried no id this skill can read");
  return held.map((b) => ({ bin_id: b.id as number, user_liquidity: b.liquidity as number }));
}

/**
 * The network fee rate in microSTX per byte, or null when it could not be read. `/v2/fees/transfer` answers with a
 * bare number (1 on 7 December 2026); it was read as an object with a `fee` field, which it never has, so every exit
 * reported a 200 microSTX default as its gas. A rate is not a total: the total is set when the transaction is built.
 */
export async function fetchFeeRate(): Promise<number | null> {
  try {
    const rate = await fetchJson<unknown>(`${HIRO_API}/v2/fees/transfer`);
    return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : null;
  } catch {
    return null;
  }
}

/** The fee in words, for the person and for MB: the rate read, or that it could not be read. */
function feeNote(rate: number | null): string {
  return rate === null
    ? "The network fee rate could not be read. The fee is set when the withdrawal is built and is shown in the wallet before signing."
    : `Network fee rate ${rate} microSTX per byte. The total fee is not estimated here: it is set when the withdrawal is built and is shown in the wallet before signing.`;
}

// ── Position analysis ───────────────────────────────────────────────────────
async function checkPosition(wallet: string, poolId: string): Promise<PositionCheck> {
  const pool = await fetchPoolInfo(poolId);
  const userBins = await fetchUserBins(wallet, poolId);

  if (userBins.length === 0) {
    return {
      has_position: false, in_range: null,
      active_bin: pool.active_bin_id, user_bins: [],
      user_bin_count: 0,
    };
  }

  const binIds = userBins.map(b => b.bin_id);
  // In range means liquidity in the active bin, the only bin that earns fees. An active bin between the lowest and
  // highest held bins, in a gap holding nothing, was called in range and "Position safe".
  const inRange = binIds.includes(pool.active_bin_id);

  return {
    has_position: true,
    in_range:     inRange,
    active_bin:   pool.active_bin_id,
    user_bins:    binIds,
    user_bin_count: binIds.length,
  };
}

// ── Decision engine ─────────────────────────────────────────────────────────
function makeDecision(
  audit: AuditResult,
  position: PositionCheck,
  /** When this wallet's bins in this pool were first seen out of range, or null when no time is kept for the pair. */
  outSince: number | null,
): { decision: ExitDecision; reason: string } {
  const signal = audit.hodlmm_signal;

  // Only a reserve verified below its backing is a reason to exit by itself. One missing from its address may only have
  // moved where the check does not look, as in October 2026, when this skill told holders of fully backed sBTC to exit.
  const missing = signal === "RED" && audit.breakdown?.reserve_left_address === true;
  const red = `(reserve_ratio: ${audit.reserve_ratio ?? "null"}, score: ${audit.score ?? "null"})`;
  if (signal === "RED" && !missing) {
    return { decision: "EXIT", reason: `Reserve signal RED: the sBTC reserve was verified below its backing ${red}` };
  }

  // A reserve that could not be verified, one that reads YELLOW (a withdrawal still settling does), or one missing from
  // its address, is no reason to exit. It is said beside whatever the position decides and turns a calm HOLD into a
  // warning not to add liquidity; it never turns anything into an exit, and never holds back one the position calls for.
  // The check's own reason goes in the bracket. Without one, that is what is said: its recommendation is a whole
  // answer of its own, and in the bracket it told the person the same thing twice.
  const why = audit.error?.trim();
  const gone = `Reserve signal RED: the sBTC reserve is missing from the signers' address ${red}. It is gone, or kept at a kind of address the check does not know. The check cannot tell which`;
  const caution = missing
    ? `${gone}, so this alone is not an exit. Do not add liquidity, and look for word from sBTC on where its reserve is before you decide to withdraw.`
    : signal === "DATA_UNAVAILABLE"
    ? `The sBTC reserve could not be verified${why ? ` (${why})` : ", and the check gave no reason"}. This is not a finding that sBTC is unbacked, and not a reason to exit. Do not add liquidity until it reads.`
    : signal === "YELLOW"
    ? `Reserve signal YELLOW (reserve_ratio: ${audit.reserve_ratio}, score: ${audit.score}). YELLOW alone is not an exit. Do not add liquidity while it reads YELLOW. The reserve check says: ${audit.recommendation}`
    : null;
  // Beside an exit made on range grounds, a missing reserve is said without "before you decide to withdraw": the
  // range has already decided, and waiting for word on the reserve would argue with the verdict it stands under.
  const besideRangeExit = missing ? `${gone}. This exit is for the range, not the reserve. Do not add liquidity.` : caution;

  // A warning is headed by what it is about: a missing reserve comes before the position, any other caution after it.
  const beside = (said: string) => !caution ? said : missing ? `${caution} ${said}` : `${said} ${caution}`;

  // No position: nothing to exit
  if (!position.has_position) {
    return { decision: caution ? "WARN" : "HOLD", reason: beside("No HODLMM position found.") };
  }

  // Out of range for too long → EXIT, on range grounds alone
  if (position.in_range === false) {
    const held = position.user_bins;
    const inGap = held.length > 0 && position.active_bin > Math.min(...held) && position.active_bin < Math.max(...held);
    const where = inGap ? "Active bin in a gap between your bins, where you hold nothing, so no fees are earned" : "Bins out of range";
    const oorSince = outSince ?? Date.now();
    const oorHours = (Date.now() - oorSince) / 3_600_000;

    if (oorHours >= OUT_OF_RANGE_GRACE_H) {
      return {
        decision: "EXIT",
        reason: `${where} for ${oorHours.toFixed(1)}h (>${OUT_OF_RANGE_GRACE_H}h grace). Active bin: ${position.active_bin}, your bins: [${position.user_bins.join(", ")}].${besideRangeExit ? ` ${besideRangeExit}` : ""}`,
      };
    }

    return {
      decision: "WARN",
      reason: beside(`${where} for ${oorHours.toFixed(1)}h (grace: ${OUT_OF_RANGE_GRACE_H}h). Monitoring.`),
    };
  }

  // In range, the reserve not verified, YELLOW or missing from its address → WARN
  if (caution) return { decision: "WARN", reason: beside("Bins in range.") };

  // GREEN + in range → HOLD
  return { decision: "HOLD", reason: "Reserve GREEN, bins in range. Position safe." };
}

// ── Safety gates ────────────────────────────────────────────────────────────
function checkCooldown(state: ExitState): { ok: boolean; remaining_min: number } {
  if (!state.last_exit_at) return { ok: true, remaining_min: 0 };
  const elapsed = Date.now() - new Date(state.last_exit_at).getTime();
  const remaining = Math.max(0, EXIT_COOLDOWN_MS - elapsed);
  return { ok: remaining === 0, remaining_min: Math.ceil(remaining / 60_000) };
}

// ── MCP command builder ─────────────────────────────────────────────────────
function buildWithdrawCommands(binIds: number[], poolId: string): McpCommand[] {
  return [{
    step: 1,
    tool: "bitflow_hodlmm_remove_liquidity",
    description: `EMERGENCY EXIT: Remove all liquidity from ${poolId} bins [${binIds.join(", ")}]`,
    params: { poolId, binIds },
  }];
}

// ── Core evaluation (exported for composability) ────────────────────────────

/**
 * Evaluate whether an emergency exit is needed for an HODLMM position.
 *
 * @param opts.wallet  - STX address of the LP
 * @param opts.poolId  - HODLMM pool ID (default: dlmm_1)
 * @param opts.confirm - If true, include executable MCP commands. If false, dry-run only.
 * @returns ExitResult with decision, MCP commands, and full breakdown.
 *
 * @example
 * import { evaluateExit } from "../hodlmm-emergency-exit/hodlmm-emergency-exit.ts"
 * const result = await evaluateExit({ wallet: "SP...", poolId: "dlmm_1" })
 * if (result.decision === "EXIT") {
 *   // Output the emergency exit command: hand result.data.mcp_commands to the wallet holder to sign
 * }
 */
export async function evaluateExit(opts: {
  wallet: string;
  poolId?: string;
  confirm?: boolean;
}, deps: {
  /** The reserve audit. Passed in only by tests, so the position read can be exercised on its own. */
  audit?: () => Promise<AuditResult>;
} = {}): Promise<ExitResult> {
  const { wallet, poolId = DEFAULT_POOL_ID, confirm = false } = opts;
  const runReserveAudit = deps.audit ?? (() => runAudit());

  if (!STX_ADDRESS_RE.test(wallet)) {
    return errorResult("INVALID_ADDRESS", `Invalid STX address: ${wallet}`, poolId, wallet);
  }

  const state = readState();

  try {
    // Step 1: Reserve audit
    const audit = await runReserveAudit();

    // Step 2: Position check
    const position = await checkPosition(wallet, poolId);

    // Step 3: Decision
    // The out-of-range time of this wallet in this pool, and of no other pair.
    const pair = pairKey(wallet, poolId);
    const { decision, reason } = makeDecision(audit, position, outOfRangeSince(state, pair));

    // Update out-of-range tracking, for this pair only
    if (position.in_range === false && outOfRangeSince(state, pair) === null) {
      setOutOfRangeSince(state, pair, new Date().toISOString());
      writeState(state);
    } else if (position.in_range !== false && Object.prototype.hasOwnProperty.call(outOfRangeTimes(state), pair)) {
      setOutOfRangeSince(state, pair, null);
      writeState(state);
    }

    // Step 4: Safety gates for EXIT
    const refusalReasons: string[] = [];
    const cooldown = checkCooldown(state);
    // Read only for an exit that would build a withdrawal. A rate that cannot be read is said, and never blocks the
    // way out: the wallet shows the fee before anything is signed.
    let feeRate: number | null = null;

    if (decision === "EXIT" && position.has_position) {
      // Cooldown check
      if (!cooldown.ok) {
        refusalReasons.push(`Exit cooldown active (${cooldown.remaining_min} min remaining)`);
      }

      feeRate = await fetchFeeRate();

      // Confirm gate
      if (!confirm) {
        refusalReasons.push("--confirm flag required to execute withdrawal");
      }
    }

    // Build MCP commands only if EXIT + no refusals
    const canExecute = decision === "EXIT" && position.has_position && refusalReasons.length === 0;
    const mcpCommands = canExecute
      ? buildWithdrawCommands(position.user_bins, poolId)
      : [];

    // Update state on successful exit command generation
    if (canExecute) {
      state.last_exit_at = new Date().toISOString();
      state.last_exit_reason = reason;
      state.last_exit_pool = poolId;
      setOutOfRangeSince(state, pair, null);
      state.total_exits += 1;
      writeState(state);
    }

    // Calculate OOR hours
    let oorHours: number | null = null;
    const pairSince = outOfRangeSince(state, pair);
    if (pairSince !== null) {
      oorHours = (Date.now() - pairSince) / 3_600_000;
      oorHours = parseFloat(oorHours.toFixed(1));
    }

    const blocked = decision === "EXIT" && refusalReasons.length > 0;
    const actionText = blocked
      ? `EXIT BLOCKED: ${refusalReasons.join("; ")}`
      : decision === "EXIT" && !position.has_position
        ? `EXIT, nothing to withdraw: ${reason}. This wallet holds no liquidity in ${poolId}, so no withdrawal is built. Do not add liquidity while this holds.`
      : decision === "EXIT"
        ? `[CRITICAL] HODLMM Exit Triggered: ${reason}`
        : decision === "WARN"
          ? `WARN: ${reason}`
          : `HOLD, ${reason}`;

    return {
      status:   blocked ? "blocked" : "success",
      decision: blocked ? "EXIT" : decision,
      action:   actionText,
      data: {
        reserve_audit:        audit,
        position_check:       position,
        exit_reason:          decision === "EXIT" || decision === "WARN" ? reason : null,
        refusal_reasons:      refusalReasons,
        mcp_commands:         mcpCommands,
        cooldown_ok:          cooldown.ok,
        cooldown_remaining_min: cooldown.remaining_min,
        gas_fee_rate_ustx_per_byte: feeRate,
        gas_estimated_stx:    null,
        gas_note:             decision === "EXIT" && position.has_position ? feeNote(feeRate) : "No withdrawal to build, so no fee was read.",
        pool_id:              poolId,
        wallet,
        confirm_required:     decision === "EXIT" && position.has_position && !confirm,
        out_of_range_hours:   oorHours,
      },
      error: null,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult("EVALUATION_FAILED", msg, poolId, wallet);
  }
}

function errorResult(code: string, message: string, poolId: string, wallet: string): ExitResult {
  return {
    status:   "error",
    // Nothing was measured, so nothing is decided: never EXIT, which a caller acting on the decision would follow.
    decision: "ERROR",
    action:   `ERROR, ${code}: ${message}. Nothing was decided and nothing was built. Do not add HODLMM liquidity until this runs cleanly.`,
    data: {
      reserve_audit: null, position_check: null,
      exit_reason: `${code}: ${message}`,
      refusal_reasons: [], mcp_commands: [],
      cooldown_ok: false, cooldown_remaining_min: 0,
      gas_fee_rate_ustx_per_byte: null, gas_estimated_stx: null, gas_note: "Nothing was built, so no fee was read.",
      pool_id: poolId, wallet,
      confirm_required: false, out_of_range_hours: null,
    },
    error: message,
  };
}

// ── CLI: doctor ─────────────────────────────────────────────────────────────
async function runDoctor(): Promise<void> {
  interface Check { name: string; ok: boolean; detail: string }
  const checks: Check[] = [];

  // 1. sBTC Proof-of-Reserve import
  try {
    const audit = await runAudit();
    checks.push({
      name: "sBTC Proof-of-Reserve (runAudit)",
      ok:   audit.status !== "error",
      detail: `signal=${audit.hodlmm_signal}, ratio=${audit.reserve_ratio}, score=${audit.score}`,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    checks.push({ name: "sBTC Proof-of-Reserve (runAudit)", ok: false, detail: msg });
  }

  // 2. HODLMM Pool API
  try {
    const pool = await fetchPoolInfo(DEFAULT_POOL_ID);
    checks.push({
      name: "Bitflow HODLMM Pool API",
      ok:   pool.active_bin_id > 0,
      detail: describePool(pool),
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    checks.push({ name: "Bitflow HODLMM Pool API", ok: false, detail: msg });
  }

  // 3. Hiro fees API
  try {
    const rate = await fetchFeeRate();
    checks.push({
      name: "Hiro Stacks Fees API",
      ok:   rate !== null,
      detail: rate === null ? "the fee rate could not be read" : `fee rate ${rate} microSTX per byte`,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    checks.push({ name: "Hiro Stacks Fees API", ok: false, detail: msg });
  }

  // 4. State file
  try {
    const state = readState();
    checks.push({
      name: "State file",
      ok:   true,
      detail: `exits=${state.total_exits}, last=${state.last_exit_at ?? "never"}`,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    checks.push({ name: "State file", ok: false, detail: msg });
  }

  const allOk = checks.every(c => c.ok);
  console.log(JSON.stringify({
    status:  allOk ? "ok" : "degraded",
    checks,
    message: allOk
      ? "All systems operational. Emergency exit pipeline ready."
      : "One or more checks failed, exit pipeline may be degraded.",
  }, null, 2));
}

// ── CLI wiring ──────────────────────────────────────────────────────────────
const program = new Command();

program
  .name("hodlmm-emergency-exit")
  .description("HODLMM Emergency Exit: autonomous capital protection for LP positions")
  .version("1.0.0");

program
  .command("doctor")
  .description("Verify all data sources, reserve oracle, and exit pipeline")
  .action(runDoctor);

program
  .command("install-packs")
  .description("No additional packs required")
  .action(() => {
    console.log(JSON.stringify({
      status: "ok",
      message: "No packs required. Depends on sbtc-proof-of-reserve (co-located).",
    }));
  });

program
  .command("run")
  .description("Evaluate HODLMM position and output the emergency exit command if conditions met")
  .requiredOption("--wallet <address>", "STX wallet address holding the HODLMM position")
  .option("--pool-id <id>", "HODLMM pool ID", DEFAULT_POOL_ID)
  .option("--confirm", "Include the withdrawal command for the wallet holder to sign. Without this flag, dry-run only.", false)
  .action(async (opts: { wallet: string; poolId: string; confirm: boolean }) => {
    const result = await evaluateExit({
      wallet:  opts.wallet,
      poolId:  opts.poolId,
      confirm: opts.confirm,
    });

    console.log(JSON.stringify(result, null, 2));

    if (result.status === "error")   process.exit(3);
    if (result.decision === "EXIT")  process.exit(2);
    if (result.decision === "WARN")  process.exit(1);
  });

// Only run CLI when this file is the entry point
if (import.meta.main) {
  program.parseAsync(process.argv).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ status: "error", error: msg }));
    process.exit(3);
  });
}
