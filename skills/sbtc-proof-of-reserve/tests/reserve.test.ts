/**
 * The sBTC reserve check never tells a person sBTC is unbacked when it could not see the reserve.
 *
 * Run: bun test skills/sbtc-proof-of-reserve/tests/reserve.test.ts
 *
 * Plain version: on 7 December 2026 this check said RED, "BTC reserve covers only 0.00% of circulating sBTC" and
 * "Exit HODLMM bins and pause operations", while sBTC was fully backed. It read the bitcoin at the address the
 * registry's aggregate key implies, which the signers swept empty on 20 October when sBTC signer release 1.4.0 moved
 * the reserve to a script-path address built from the registry's signer set. It also read the supply from Hiro's
 * stale token metadata (2,481.83 sBTC, against 1,131.94 on chain), and took sBTC's price from one source times a thin
 * sBTC/pBTC pool.
 *
 * The answers in fixtures/reserve-2026-12-07.json were read live on 7 December 2026 (Hiro and mempool.space, read
 * only). The price answers are the scout's fixture of the same day.
 */
import { describe, expect, test } from "bun:test";
import * as por from "../sbtc-proof-of-reserve.ts";
import { changesPage, keptUp, longAgo, quiet, signerChange, signersSince, stacksBlocks } from "./hiro-answers.ts";

const REC = await Bun.file(new URL("./fixtures/reserve-2026-12-07.json", import.meta.url).pathname).json();
const FEEDS = await Bun.file(new URL("../../zbg-yield-scout/tests/fixtures/price-feeds-2026-12-07.json", import.meta.url).pathname).json();
const DEC26 = await Bun.file(new URL("./fixtures/signers-2026-12-26.json", import.meta.url).pathname).json();
const LIVE = "bc1psptt20t7g8u0sz629k4y27c8lqd3kh6zqds4937s2hxecl7d7afsrhteyx";
const SWEPT = "bc1pkwxwvhvtu5vc2rvw0emetlwf6z0jxj32geng57dsa8jgl47p84lspwnc8x";
const SUPPLY = 1131.93859713;
const NOW_S = FEEDS.coingecko.bitcoin.last_updated_at + 30;

type Answer = { body: unknown } | { failed: string };

/** The Bitcoin tip these tests read at, unless a test names another. */
const TIP = 979170;
/** The Bitcoin block the signers took over at, unless a test names another. */
const TOOK_OVER = 978_000;

/**
 * Reads served from recorded answers, every one written down so a test can say what was and was not asked. The
 * address's history holds one old deposit unless a test gives one: no payout in the window. Stacks kept up with every Bitcoin
 * block, and the registry's signers took over at TOOK_OVER, unless a test says otherwise.
 */
function recorded(over: {
  signers?: Answer; supply?: Answer; address?: (a: string) => Answer; tip?: Answer; txs?: (a: string, after: string | null) => Answer;
  blocks?: Answer; changes?: Answer | ((skip: number) => Answer);
} = {}) {
  const asked: string[] = [];
  const io = {
    callRead: async (contract: string, fn: string): Promise<Answer> => {
      asked.push(`${contract}::${fn}`);
      if (contract === por.RESERVE_REGISTRY && fn === "get-current-signer-data") return over.signers ?? { body: REC.signer_data };
      if (contract === por.RESERVE_TOKEN && fn === "get-total-supply") return over.supply ?? { body: REC.supply };
      return { failed: `this test serves no ${contract}::${fn}` };
    },
    addressInfo: async (address: string): Promise<Answer> => {
      asked.push(`address ${address}`);
      if (over.address) return over.address(address);
      return address === LIVE ? { body: REC.signers_address } : address === SWEPT ? { body: REC.swept_address } : { failed: "HTTP 400" };
    },
    tipHeight: async (): Promise<Answer> => {
      asked.push("tip");
      return over.tip ?? { body: TIP };
    },
    addressTxs: async (address: string, after: string | null): Promise<Answer> => {
      asked.push(`history ${address} after ${after}`);
      return over.txs ? over.txs(address, after) : quiet;
    },
    stacksBurnBlocks: async (): Promise<Answer> => {
      asked.push("Stacks' Bitcoin blocks");
      const tip = over.tip && "body" in over.tip ? over.tip.body : TIP;
      return over.blocks ?? keptUp(typeof tip === "number" ? tip : TIP);
    },
    signerChanges: async (skip: number): Promise<Answer> => {
      asked.push(skip === 0 ? "signer changes" : `signer changes after ${skip}`);
      if (typeof over.changes === "function") return over.changes(skip);
      return over.changes ?? signersSince(over.signers ?? { body: REC.signer_data }, TOOK_OVER);
    },
  };
  return { asked, io };
}

// The address's history as mempool.space lists it. A recipient here is a stand-in, not an address anyone holds.
const RECIPIENT = "bc1q-a-withdrawal-recipient";
let txCount = 0;
/**
 * A confirmed transaction at `height`: spending from `from` when it is the signers' address, paying `paid` sats out and
 * `change` back to the signers' address.
 */
function tx(height: number, paid: number, from = LIVE, change = 1_000_000) {
  txCount += 1;
  return {
    txid: txCount.toString(16).padStart(64, "0"),
    status: { confirmed: true, block_height: height, block_time: 1_765_000_000 },
    vin: [
      { prevout: { scriptpubkey_address: from, scriptpubkey_type: "v1_p2tr", value: paid + change } },
      { prevout: { scriptpubkey_address: "bc1p-a-deposit", scriptpubkey_type: "v1_p2tr", value: 50_000 } },
    ],
    vout: [
      { scriptpubkey_address: LIVE, scriptpubkey_type: "v1_p2tr", value: change },
      { scriptpubkey_type: "op_return", value: 0 },
      ...(paid > 0 ? [{ scriptpubkey_address: RECIPIENT, scriptpubkey_type: "v0_p2wpkh", value: paid }] : []),
    ],
  };
}
/** A history of one page: these transactions, then one from long before any window. */
const history = (...txs: unknown[]) => (_a: string, after: string | null): Answer => ({ body: after === null ? [...txs, longAgo] : [] });
/** The token's supply answer for a supply in satoshis. */
const supplyOf = (sats: number): Answer => ({ body: { okay: true, result: "0x0701" + BigInt(sats).toString(16).padStart(32, "0") } });

// Clarity values written out, to build registry answers in every shape.
const hex8 = (n: number) => n.toString(16).padStart(8, "0");
const cUint = (n: bigint) => "01" + n.toString(16).padStart(32, "0");
const cBuff = (h: string) => "02" + hex8(h.length / 2) + h;
const cList = (items: string[]) => "0b" + hex8(items.length) + items.join("");
const cName = (s: string) => s.length.toString(16).padStart(2, "0") + Buffer.from(s, "latin1").toString("hex");
const cTuple = (fields: [string, string][]) => "0c" + hex8(fields.length) + fields.map(([k, v]) => cName(k) + v).join("");
const PRINCIPAL = "0514cea1529da4dd1d7c1535501d3de4eb9461485fc0";
const AGGREGATE = "02d99ad0f0111a7e9aaa2ed22940efec98db0ece9b9475e61e1eec65a6e7f3af69";
const RECORDED_SET = por.parseSignerSet({ body: REC.signer_data });
if ("why" in RECORDED_SET) throw new Error(`the recorded signer data did not parse: ${RECORDED_SET.why}`);
const KEYS = RECORDED_SET.keys;
const signerData = (keys: string[], threshold: bigint, aggregate = AGGREGATE): Answer => ({
  body: {
    okay: true,
    result: "0x" + cTuple([
      ["current-aggregate-pubkey", cBuff(aggregate)],
      ["current-signature-threshold", cUint(threshold)],
      ["current-signer-principal", PRINCIPAL],
      ["current-signer-set", cList(keys.map(cBuff))],
    ]),
  },
});
/** An address holding `sats`, after receiving `received` in all. */
const addressBody = (sats: number, address = LIVE, received = sats + 1000) => ({
  body: { address, chain_stats: { funded_txo_count: 2, funded_txo_sum: received, spent_txo_count: 1, spent_txo_sum: received - sats, tx_count: 2 } },
});
/** A recorded signer change's own keys and threshold, read back from its arguments. */
const keysOf = (row: any): string[] => row.tx.contract_call.function_args[0].hex.slice(12).match(/.{76}/g).map((k: string) => k.slice(10));
const thresholdOf = (row: any): number => parseInt(row.tx.contract_call.function_args[2].hex.slice(4), 16);
const satsFor = (ratio: number) => Math.round(SUPPLY * ratio * 1e8);
/** sBTC's testnet vector: 15 distinct signer keys, 11 of which must sign. */
const TESTNET_KEYS = [
  "03fc6197a1396680f7acc4241ac3935ba4af560deac0224abec45c47c5e73ea638", "0390d76b21867e9c5aa25a903423d3ddb0da65604f0470390ed903f2056c5adb4b",
  "03fb16c76ae6773951b2ea957f723dc0f5f4ccd795313793308a38a37a3c4aa582", "024681893c76fb2d52bdbcd6341c66f15f14698aed638d6c1a2fc9440948b5f11a",
  "0341a8f3562d805ab240c2ce2dd220313329ef75459f115bd818b250a2ad2df6aa", "02a963be44cd7efd07e59e28f02f5d2bafdf28b5b13b3b13b5c2a9e3f4c1b1e5bf",
  "03c4382afb075bf577acbb13196e6130c386a3d8261326402f587fb7c42d0dbd5e", "02c2b53974a2b1a05103a7c42a4861c859c9b999ed196c065bcec952438ae8ec9b",
  "034646af6402dab3a265688b2ea67a7aa88d9fc6eca663385a6e92336f7f081c59", "02629d043197e659ac45f0332b219760b9542d22499ff6431c113ec64d60e86628",
  "033f3dd6b1e8e4cfff219054dce240d312b6deda10386c3a815459224a2ba0f411", "031c7e1267b272d5a11257f46c61e0e5005337ebcebb6f2b71798addfd04e5a38a",
  "02ae3a560f4f67ce8c0f4b2e46d24f51232a768cfc69cf08a02ea02426d77bd64c", "026fb0b3c3ea60a3197e94f2dcd37d7f302e6d33c75351f4f5024e9c31ac327c11",
  "0374e256948a14799c2a788960ab6657dc5d322b070abae4ce83b2a0df4df2c727",
];

describe("where the sBTC reserve is, read from the chain", () => {
  test("the registry's signer set gives the address that holds the reserve today, never the address its aggregate key swept empty", async () => {
    const { asked, io } = recorded();
    const r = await por.readReserve(io);
    expect(r.verified).toBe(true);
    if (!r.verified) return;
    expect(r.signer_address).toBe(LIVE);
    expect(r.btc_reserve).toBe(1131.9390533);
    expect(r.sbtc_circulating).toBe(SUPPLY);
    expect(r.signal).toBe("GREEN");
    expect(r.ratio).toBeCloseTo(1.0000004, 6);
    expect(asked).not.toContain(`address ${SWEPT}`);
    expect(asked.some((a) => a.includes("aggregate-pubkey"))).toBe(false);
  });

  test("the encoder these tests build registry answers with reproduces the recorded answer exactly", () => {
    expect(signerData(KEYS, 8n)).toEqual({ body: REC.signer_data });
    expect(KEYS.length).toBe(11);
  });

  test("sBTC's own key-set vectors, which sBTC checked against Bitcoin Core, give their published outputs", () => {
    const vectors: [string[], number, string][] = [
      [[...por.RESERVE_SELF_TEST.keys], 2, "bc1pgn2zch7uryvp3egwcev36ggr79lvyacurg82thqah9w22mwnw76suyrzc8"],
      [TESTNET_KEYS, 11, "bc1px6lwadud9mlktw4xp7x6rxd4angxa6pnm57g7c6qlzmdgyp2t9wq8r48cx"],
      [["027212421e4a9c34e251a7cd523146c4434451e42c230d576b07fe8874f97a694d"], 1, "bc1p5q2dgmz7cswh6pvh255ku8gj2ek2wstdxur6w7ya9g7g3ms7aj3qgzq9md"],
    ];
    for (const [keys, threshold, address] of vectors) expect(por.signersAddress({ keys, threshold })).toBe(address);
  });

  test("the derivation itself refuses a signer set sBTC does not allow, so a set that slipped past the registry check gives no address", () => {
    const bad: [string, { keys: string[]; threshold: number }][] = [
      ["seventeen keys", { keys: [...KEYS, ...TESTNET_KEYS.slice(0, 6)], threshold: 8 }],
      ["a threshold above the keys", { keys: KEYS, threshold: 12 }],
      ["a threshold of zero", { keys: KEYS, threshold: 0 }],
      ["a key twice", { keys: [...KEYS.slice(0, 10), KEYS[0]], threshold: 8 }],
      ["no keys", { keys: [], threshold: 1 }],
    ];
    const wrong: string[] = [];
    for (const [name, set] of bad) {
      try {
        wrong.push(`${name}: ${por.signersAddress(set)}`);
      } catch {
        // Refused, as it should be.
      }
    }
    expect(wrong).toEqual([]);
  });

  test("the script derived from the registry is the one the signers sign with on chain, under sBTC's unspendable internal key", () => {
    expect(por.signersScript(RECORDED_SET).toString("hex")).toBe(REC.signers_spend.script);
    // The control block: leaf version 0xc0 with the output key's parity, then the internal key.
    expect(REC.signers_spend.control_block.slice(2)).toBe(por.SIGNERS_INTERNAL_KEY);
    // Key order does not matter, as in sBTC's own key set.
    expect(por.signersAddress({ keys: [...KEYS].reverse(), threshold: 8 })).toBe(LIVE);
  });

  test("a derivation that has broken fails its own test vector, so no address is read at all", async () => {
    // Every reading runs the test before it asks anything.
    const src = await Bun.file(new URL("../sbtc-proof-of-reserve.ts", import.meta.url).pathname).text();
    expect(src).toMatch(/export async function readReserve\(io: ReserveIo\): Promise<ReserveReading> \{\n(?:.*\n){2}  const broken = reserveSelfTest\(\);\n  if \(broken\) return unverified\(broken\);\n/);
    expect(por.reserveSelfTest()).toBeNull();
    expect(por.reserveSelfTest(() => SWEPT)).toContain("expected");
    expect(por.reserveSelfTest(() => { throw new Error("tweak failed"); })).toContain("tweak failed");
  });

  test("a future rotation's registry field, 0xFF and a block hash where a key was, does not stop the reading", async () => {
    const { io } = recorded({ signers: signerData(KEYS, 8n, "ff" + "ab".repeat(32)) });
    const r = await por.readReserve(io);
    expect(r.verified && r.signer_address).toBe(LIVE);
  });
});

describe("sBTC's supply", () => {
  test("an ok-wrapped supply is read as it is: 1,131.94 sBTC, never Hiro's stale 2,481.83", () => {
    expect(por.parseSupply({ body: REC.supply })).toEqual({ sbtc: SUPPLY });
  });

  test("the class: only an (ok uint) above zero is a supply; every other shape is a reason, never a figure", () => {
    const shapes: [string, Answer, boolean][] = [
      ["ok uint", { body: REC.supply }, true],
      ["bare uint", { body: { okay: true, result: "0x01" + "0".repeat(22) + "1a5ae13a81" } }, false],
      ["err uint", { body: { okay: true, result: "0x0801" + "0".repeat(22) + "1a5ae13a81" } }, false],
      ["ok int", { body: { okay: true, result: "0x0700" + "0".repeat(22) + "1a5ae13a81" } }, false],
      ["ok zero", { body: { okay: true, result: "0x0701" + "0".repeat(32) } }, false],
      ["ok uint with bytes after it", { body: { okay: true, result: REC.supply.result + "00" } }, false],
      ["ok uint cut short", { body: { okay: true, result: REC.supply.result.slice(0, -2) } }, false],
      ["okay false", { body: { okay: false, cause: "Unchecked(NoSuchContract)" } }, false],
      ["no result", { body: { okay: true } }, false],
      ["not hex", { body: { okay: true, result: "0x07zz" } }, false],
      ["a list", { body: [] }, false],
      ["throttled", { failed: "throttled, HTTP 429" }, false],
      ["server error", { failed: "HTTP 503" }, false],
    ];
    const wrong: string[] = [];
    for (const [name, answer, read] of shapes) {
      const got = por.parseSupply(answer);
      if (read !== "sbtc" in got) wrong.push(`${name}: ${JSON.stringify(got)}`);
      if ("sbtc" in got && !(got.sbtc > 0)) wrong.push(`${name}: a supply of ${got.sbtc}`);
      if ("why" in got && !got.why) wrong.push(`${name}: no reason given`);
    }
    expect(wrong).toEqual([]);
  });

  /** The network as the live reads meet it: each URL answered from the recorded answers, and every URL asked kept. */
  async function live(supply: () => Response) {
    const urls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      urls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/metadata/")) return Response.json({ total_supply: REC.stale_metadata_total_supply });
      if (url.endsWith("/sbtc-registry/get-current-signer-data")) return Response.json(REC.signer_data);
      if (url.endsWith("/sbtc-token/get-total-supply")) return supply();
      if (url.endsWith(`/address/${LIVE}`)) return Response.json(REC.signers_address);
      if (url.endsWith(`/address/${SWEPT}`)) return Response.json(REC.swept_address);
      return new Response("not here", { status: 404 });
    }) as typeof fetch;
    try {
      const peg = async () => por.pegReading({ failed: "not asked" }, { failed: "not asked" }, NOW_S);
      return { audit: await por.runAudit(80, { peg, fees: async () => null, heights: async () => null }), urls };
    } finally {
      globalThis.fetch = original;
    }
  }

  test("the live reads ask the registry's signer set, the token's supply and the address derived from them, and nothing else", async () => {
    const { audit, urls } = await live(() => Response.json(REC.supply));
    expect(audit.hodlmm_signal).toBe("GREEN");
    expect(audit.breakdown?.sbtc_circulating).toBe(SUPPLY);
    expect(urls.sort()).toEqual([
      `GET https://mempool.space/api/address/${LIVE}`,
      "POST https://api.mainnet.hiro.so/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-registry/get-current-signer-data",
      "POST https://api.mainnet.hiro.so/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-token/get-total-supply",
    ]);
  });

  test("a supply that cannot be read is said, never taken from Hiro's token metadata, whose figure was stale", async () => {
    for (const supply of [() => new Response("busy", { status: 503 }), () => new Response("slow down", { status: 429 })]) {
      const { audit, urls } = await live(supply);
      expect(audit.hodlmm_signal).toBe("DATA_UNAVAILABLE");
      expect(audit.recommendation).toMatch(/HTTP 503|throttled, HTTP 429/);
      expect(urls.filter((u) => u.includes("/metadata/"))).toEqual([]);
      // A throttled read is a failed read, said as one: asked once, never again in the same run.
      expect(urls.filter((u) => u.endsWith("/get-total-supply")).length).toBe(1);
    }
  });
});

describe("the class: no false red, no false 0%, no false exit", () => {
  const registries: [string, Answer, boolean][] = [
    ["clean", { body: REC.signer_data }, true],
    ["throttled", { failed: "throttled, HTTP 429" }, false],
    ["okay false", { body: { okay: false } }, false],
    ["okay false, with a result beside it", { body: { okay: false, result: REC.signer_data.result } }, false],
    ["not hex", { body: { okay: true, result: "0xnope" } }, false],
    ["cut short", { body: { okay: true, result: REC.signer_data.result.slice(0, -10) } }, false],
    ["bytes after the value", { body: { okay: true, result: REC.signer_data.result + "00" } }, false],
    ["the aggregate key alone", { body: REC.aggregate_pubkey }, false],
    ["no signers", signerData([], 1n), false],
    ["threshold zero", signerData(KEYS, 0n), false],
    ["threshold above the signers", signerData(KEYS, 12n), false],
    ["a key listed twice", signerData([...KEYS.slice(0, 10), KEYS[0]], 8n), false],
    ["a key that is not a point", signerData([...KEYS.slice(0, 10), "02" + "ff".repeat(32)], 8n), false],
    ["a 32-byte key", signerData([...KEYS.slice(0, 10), KEYS[10].slice(2)], 8n), false],
    ["seventeen signers", signerData([...KEYS, ...TESTNET_KEYS.slice(0, 6)], 8n), false],
    ["sixteen signers", signerData([...KEYS, ...TESTNET_KEYS.slice(0, 5)], 9n), true],
    ["as many signatures as signers", signerData(KEYS, 11n), true],
    ["a rotation's 0xFF field where the aggregate key was", signerData(KEYS, 8n, "ff" + "ab".repeat(32)), true],
    ["no signer set in the tuple", { body: { okay: true, result: "0x" + cTuple([["current-signature-threshold", cUint(8n)]]) } }, false],
    ["the threshold as a buffer", { body: { okay: true, result: "0x" + cTuple([["current-signature-threshold", cBuff("08")], ["current-signer-set", cList(KEYS.map(cBuff))]]) } }, false],
  ];
  const supplies: [string, Answer, boolean][] = [
    ["clean", { body: REC.supply }, true],
    ["zero", { body: { okay: true, result: "0x0701" + "0".repeat(32) } }, false],
    ["err", { body: { okay: true, result: "0x0801" + "0".repeat(32) } }, false],
    ["okay false, with a result beside it", { body: { okay: false, result: REC.supply.result } }, false],
    ["failed", { failed: "HTTP 500" }, false],
  ];
  // Each address answer with the ratio it implies when read, or null when it is no reading.
  const addresses: [string, (a: string) => Answer, number | null][] = [
    ["funded as on 7 December", (a) => ({ body: { ...REC.signers_address, address: a } }), 1.0000004],
    ["backed exactly", (a) => addressBody(satsFor(1), a), 1],
    ["short by a hair", (a) => addressBody(satsFor(0.997), a), 0.997],
    ["short", (a) => addressBody(satsFor(0.9), a), 0.9],
    ["holding a little, as after a rotation before its sweep", (a) => addressBody(satsFor(0.3), a), 0.3],
    ["dust", (a) => addressBody(546, a), 0],
    ["empty", (a) => addressBody(0, a), 0],
    ["server error", () => ({ failed: "HTTP 503" }), null],
    ["not found", () => ({ failed: "HTTP 404" }), null],
    ["throttled", () => ({ failed: "throttled, HTTP 429" }), null],
    ["not JSON", () => ({ failed: "the answer was not JSON" }), null],
    ["another address's answer", () => ({ body: REC.swept_address }), null],
    ["another address's answer, holding the whole reserve", () => ({ body: { ...REC.signers_address, address: SWEPT } }), null],
    ["spent above funded", (a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 5, spent_txo_sum: 9 } } }), null],
    ["figures as strings", (a) => ({ body: { address: a, chain_stats: { funded_txo_sum: "113193903518", spent_txo_sum: "0" } } }), null],
    ["no chain_stats", (a) => ({ body: { address: a } }), null],
    ["more than all the bitcoin there will ever be", (a) => addressBody(2_100_000_000_000_001, a), null],
    ["running totals past exact whole numbers, as they will be in time", (a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 2 ** 60 + satsFor(1), spent_txo_sum: 2 ** 60 } } }), 1],
    ["a total that is not a whole number", (a) => ({ body: { address: a, chain_stats: { funded_txo_sum: 113193905330.5, spent_txo_sum: 0 } } }), null],
  ];
  const peg = por.pegReading({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);

  test("every registry, supply and address answer: a reading is verified only when all three are clean and the address holds at least half the supply; only a verified shortfall is RED", async () => {
    const wrong: string[] = [];
    for (const [rName, rAnswer, rClean] of registries) for (const [sName, sAnswer, sClean] of supplies) for (const [aName, aAnswer, ratio] of addresses) {
      const tag = `registry ${rName}, supply ${sName}, address ${aName}`;
      const reading = await por.readReserve(recorded({ signers: rAnswer, supply: sAnswer, address: aAnswer }).io);
      const audit = por.auditFrom(reading, peg, { fastestFee: 3, congestion: "low" }, { stacks: 1, btc: 1 });
      const verified = rClean && sClean && ratio !== null && ratio >= por.RESERVE_ROTATION_FLOOR;
      if (reading.verified !== verified) { wrong.push(`${tag}: verified ${reading.verified}, want ${verified}`); continue; }
      if (!reading.verified) {
        if ((reading.btc_reserve as unknown) !== null) wrong.push(`${tag}: btc_reserve ${reading.btc_reserve} on a reading not verified`);
        // The reason names the first read that did not check, in the order they are checked, or the half line.
        const source = !rClean ? /^sBTC's registry / : !sClean ? /^sBTC's token contract / : ratio === null ? /^mempool\.space/ : /under half/;
        if (!source.test(reading.why)) wrong.push(`${tag}: the reason "${reading.why}" does not name what failed`);
        if (audit.hodlmm_signal !== "DATA_UNAVAILABLE" || audit.reserve_ratio !== null || audit.score !== null || audit.status !== "error") {
          wrong.push(`${tag}: ${audit.hodlmm_signal}, ratio ${audit.reserve_ratio}, score ${audit.score}, status ${audit.status}`);
        }
        if (/0\.00%|\bRED\b|exit hodlmm|covers only/i.test(audit.recommendation)) wrong.push(`${tag}: "${audit.recommendation}"`);
        if (!/could not verify/i.test(audit.recommendation)) wrong.push(`${tag}: does not say it could not verify`);
        continue;
      }
      const want = (ratio as number) >= por.RESERVE_GREEN ? "GREEN" : (ratio as number) >= por.RESERVE_YELLOW ? "YELLOW" : "RED";
      if (reading.signal !== want || audit.hodlmm_signal !== want) wrong.push(`${tag}: ${reading.signal} and ${audit.hodlmm_signal}, want ${want}`);
      if (Math.abs(reading.ratio - (ratio as number)) > 1e-6) wrong.push(`${tag}: ratio ${reading.ratio}, want ${ratio}`);
      if (/exit hodlmm/i.test(audit.recommendation) !== (want === "RED")) wrong.push(`${tag}: exit advice "${audit.recommendation}" on ${want}`);
      // The status and score never contradict the signal: GREEN is ok here (low fees, prices agreeing), YELLOW a warning
      // capped at 50, RED critical at 0.
      const status = { GREEN: "ok", YELLOW: "warning", RED: "critical" }[want];
      if (audit.status !== status) wrong.push(`${tag}: status ${audit.status} on ${want}`);
      if (want === "YELLOW" && !((audit.score ?? 100) <= 50)) wrong.push(`${tag}: score ${audit.score} on YELLOW`);
      if (want === "RED" && audit.score !== 0) wrong.push(`${tag}: score ${audit.score} on RED`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  test("a verified shortfall is still RED, and still says how short and to exit", async () => {
    const reading = await por.readReserve(recorded({ address: (a) => addressBody(satsFor(0.9), a) }).io);
    const audit = por.auditFrom(reading, peg, null, null);
    expect(audit.hodlmm_signal).toBe("RED");
    expect(audit.status).toBe("critical");
    expect(audit.recommendation).toContain("covers only 90.00% of circulating sBTC");
    expect(audit.recommendation).toContain("Exit HODLMM bins");
  });

  test("today's answers say fully backed, with the figures and the address", async () => {
    const audit = por.auditFrom(await por.readReserve(recorded().io), peg, { fastestFee: 3, congestion: "low" }, { stacks: 1, btc: 1 });
    expect(audit.hodlmm_signal).toBe("GREEN");
    expect(audit.status).toBe("ok");
    expect(audit.recommendation).toContain("sBTC is fully backed");
    expect(audit.recommendation).toContain("1,131.9390533 BTC");
    expect(audit.recommendation).toContain(LIVE);
    expect(audit.breakdown?.signer_address).toBe(LIVE);
    expect(audit.breakdown?.sbtc_circulating).toBe(SUPPLY);
  });

  test("'fully backed' is said only at 100% or more; just under it, 'backed within 0.1%'", async () => {
    const at = async (sats: number) => por.auditFrom(await por.readReserve(recorded({ address: (a) => addressBody(sats, a) }).io), peg, null, null);
    const full = await at(satsFor(1));
    expect(full.recommendation).toContain("sBTC is fully backed");
    const under = await at(satsFor(1) - 1);
    expect(under.hodlmm_signal).toBe("GREEN");
    expect(under.recommendation).not.toContain("fully backed");
    expect(under.recommendation).toContain("sBTC is backed within 0.1%");
    expect((await at(satsFor(0.9995))).recommendation).toContain("backed within 0.1%");
  });
});

describe("no figure contradicts the verdict beside it: a share under a line is never printed as on it", () => {
  const peg = por.pegReading({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);
  const S = 248_000_000_000;

  test("the cut itself: down, never up, and never onto the line the verdict put it under", () => {
    expect(por.reservePercent(0.994996)).toBe("99.49%");
    expect(por.reservePercent(0.995)).toBe("99.50%");
    expect(por.reservePercent(0.9989996)).toBe("99.89%");
    expect(por.reservePercent(0.4999996)).toBe("49.99%");
    expect(por.reservePercent(0)).toBe("0.00%");
    // Division alone must not cost a hundredth: 1,239.752 over 2,480 is 49.99%.
    expect(por.reservePercent(123_975_200_000 / 1e8 / 2480)).toBe("49.99%");
    expect(por.reserveFloor(0.9949996, 6)).toBe(0.994999);
    expect(por.reserveFloor(0.9999996, 6)).toBe(0.999999);
    expect(por.reserveFloor(1, 6)).toBe(1);
    // Half a satoshi under a line, on today's supply, is under it: the allowance for division is far smaller than that.
    expect(por.reservePercent(112_627_890_414 / 1e8 / 1131.93859713)).toBe("99.49%");
    // A share the verdict put under a line, so close that the allowance for division would lift it onto the line, stays under.
    expect(0.995 - 1e-15 < por.RESERVE_YELLOW && 0.999 - 1e-15 < por.RESERVE_GREEN).toBe(true);
    expect(por.reservePercent(0.995 - 1e-15, por.RESERVE_YELLOW)).toBe("99.49%");
    expect(por.reserveFloor(0.999 - 1e-15, 6, por.RESERVE_GREEN)).toBe(0.998999);
    expect(por.reserveFloor(0.5 - 1e-15, 4, por.RESERVE_ROTATION_FLOOR)).toBe(0.4999);
    expect([por.reserveLine("RED"), por.reserveLine("YELLOW"), por.reserveLine("GREEN")]).toEqual([por.RESERVE_YELLOW, por.RESERVE_GREEN, Infinity]);
  });

  test("the class: every share a few satoshis either side of every line, with and without a payout: the percentages said agree with the signal", async () => {
    const wrong: string[] = [];
    const lines = [por.RESERVE_ROTATION_FLOOR, por.RESERVE_YELLOW, por.RESERVE_GREEN, 1];
    for (const line of lines) for (const off of [-1_000_000, -100_000, -1000, -1, 0, 1, 1000]) for (const paidBack of [0, 0.002]) {
      const now = Math.round(S * line) + off;
      const paid = Math.round(S * paidBack);
      const reading = await por.readReserve(recorded({
        supply: supplyOf(S), address: (a) => addressBody(now, a, S * 2), tip: { body: 979_100 },
        txs: history(...(paid > 0 ? [tx(979_090, paid)] : [])),
      }).io);
      const tag = `${line * 100}% ${off >= 0 ? "+" : ""}${off} sats, ${paidBack * 100}% paid out`;
      if (!reading.verified) { wrong.push(`${tag}: ${reading.why}`); continue; }
      const audit = por.auditFrom(reading, peg, null, null);
      const top = reading.signal === "RED" ? 99.5 : reading.signal === "YELLOW" ? 99.9 : Infinity;
      // "RED under 99.5%" names the line itself; every other percentage is a share and must be under it.
      const shares = [...audit.recommendation.replace("RED under 99.5%", "").matchAll(/(\d+\.\d\d)%/g)].map((m) => Number(m[1]));
      if (reading.signal !== "GREEN" && shares.length === 0) wrong.push(`${tag}: no share said: "${audit.recommendation}"`);
      if (shares.some((x) => x >= top)) wrong.push(`${tag}: ${reading.signal} beside ${shares.join(", ")}: "${audit.recommendation}"`);
      if (reading.since_block !== null && shares[0] >= 50) wrong.push(`${tag}: under half beside ${shares[0]}`);
      // And GREEN is "fully backed" only at 100% or more.
      if (reading.signal === "GREEN" && audit.recommendation.includes("fully backed") !== now >= S) wrong.push(`${tag}: "${audit.recommendation}"`);
    }
    expect(wrong).toEqual([]);
  });

  test("99.4996% is RED and says 99.49%, where it said 99.50%", async () => {
    const reading = await por.readReserve(recorded({ supply: supplyOf(S), address: (a) => addressBody(Math.round(S * 0.994996), a) }).io);
    const audit = por.auditFrom(reading, peg, null, null);
    expect(audit.hodlmm_signal).toBe("RED");
    expect(audit.recommendation).toContain("BTC reserve covers only 99.49% of circulating sBTC");
  });
});

/**
 * 4 December 2026, as sBTC's chain shows it: two withdrawals of 51 BTC paid out together from the signers' address in
 * Bitcoin block 978,794 and burned on Stacks at 978,799 and 978,800. Supply was about 2,480 sBTC, so for those blocks the
 * address held about 102 BTC under it (95.9%). Read here at 978,796, before the burn.
 */
const DEC4 = { supply: 248_000_000_000, balance: 237_800_000_000, payout: 10_200_000_000, height: 978_794, tip: 978_796 };
const N = por.RESERVE_SETTLING_BLOCKS;

describe("a withdrawal settling: sBTC pays the bitcoin out before it burns the sBTC", () => {
  const peg = por.pegReading({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);
  const dec4 = () => recorded({
    supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip },
    txs: history(tx(DEC4.tip, 0, "bc1q-someone-sending-dust"), tx(DEC4.height, DEC4.payout), tx(978_760, 0)),
  });

  test("the 4 December case, read before the burn: never RED, never 'verified below its backing', never advice to exit", async () => {
    const reading = await por.readReserve(dec4().io);
    expect(reading.verified).toBe(true);
    if (!reading.verified) return;
    expect(reading.signal).toBe("YELLOW");
    expect(reading.settling).toBe(true);
    expect(reading.paid_out_btc).toBe(102);
    expect(reading.ratio).toBeCloseTo(0.95887, 5);
    const audit = por.auditFrom(reading, peg, null, null);
    expect(audit.hodlmm_signal).toBe("YELLOW");
    expect(audit.status).toBe("warning");
    expect(audit.recommendation).not.toMatch(/exit hodlmm|verified below|covers only|pause operations/i);
    // Said as what is known: the address paid bitcoin out, which a settling withdrawal and a loss both look like.
    expect(audit.recommendation).toContain("paid out 102 BTC in the last 24 Bitcoin blocks, which is what a withdrawal still settling looks like");
    expect(audit.recommendation).toContain("It cannot yet be told apart from a loss.");
    expect(audit.recommendation).toContain("Once those payouts are 24 blocks old they no longer count, and a gap still there is a shortfall, RED under 99.5%");
    expect(audit.recommendation).not.toMatch(/not a finding that sBTC is short|explains? the gap|A withdrawal is settling/);
    expect(audit.recommendation).toContain("Do not add HODLMM liquidity");
  });

  test("the same payout once it is older than the window, with the gap still there, is RED and says to exit", async () => {
    const { io } = recorded({
      supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.height + N },
      txs: history(tx(DEC4.height + 3, 0, "bc1q-someone-sending-dust"), tx(DEC4.height, DEC4.payout)),
    });
    const audit = por.auditFrom(await por.readReserve(io), peg, null, null);
    expect(audit.hodlmm_signal).toBe("RED");
    expect(audit.status).toBe("critical");
    // 2,378 of 2,480 is 95.887%: said rounded down, never up.
    expect(audit.recommendation).toContain("covers only 95.88% of circulating sBTC");
    expect(audit.recommendation).toContain("with no payout in the last 24 Bitcoin blocks to explain it");
    expect(audit.recommendation).toContain("Exit HODLMM bins");
  });

  test("a shortfall with no recent payout is RED at once, and what the address paid back to itself is no payout", async () => {
    // The signers' own sweep two blocks ago moved the whole balance back to their address and paid nobody.
    const sweep = tx(DEC4.tip - 2, 0, LIVE, DEC4.balance);
    const { io } = recorded({ supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip }, txs: history(sweep, tx(978_700, DEC4.payout)) });
    const reading = await por.readReserve(io);
    expect(reading.verified && reading.signal).toBe("RED");
  });

  test("the class: payout size and age, with and without a real loss: RED only for a gap the window's payouts leave; exit advice only on RED", async () => {
    const wrong: string[] = [];
    const supply = 248_000_000_000;
    // Shares and losses kept off the 99.9% and 99.5% lines, so the expected signal never rests on rounding.
    for (const share of [0.0004, 0.002, 0.0412, 0.3]) for (const age of [0, 5, 19, N - 1, N, N + 40]) for (const loss of [0, 0.0007, 0.02]) {
      const payout = Math.round(supply * share);
      const balance = supply - payout - Math.round(supply * loss);
      const { io } = recorded({
        supply: supplyOf(supply), address: (a) => addressBody(balance, a), tip: { body: DEC4.tip },
        txs: history(tx(DEC4.tip - age, payout)),
      });
      const reading = await por.readReserve(io);
      const audit = por.auditFrom(reading, peg, null, null);
      const tag = `payout ${share * 100}% ${age} blocks ago, loss ${loss * 100}%`;
      const raw = balance / supply;
      const covered = (balance + (age < N ? payout : 0)) / supply;
      const want = raw >= por.RESERVE_GREEN ? "GREEN" : covered >= por.RESERVE_YELLOW ? "YELLOW" : "RED";
      if (!reading.verified) { wrong.push(`${tag}: not verified (${reading.why})`); continue; }
      if (reading.signal !== want) wrong.push(`${tag}: ${reading.signal}, want ${want}`);
      if (reading.settling !== (want !== "GREEN" && covered >= por.RESERVE_GREEN)) wrong.push(`${tag}: settling ${reading.settling}`);
      if (loss === 0 && age < N && reading.signal === "RED") wrong.push(`${tag}: a withdrawal settling read RED`);
      if ((audit.status === "critical") !== (want === "RED")) wrong.push(`${tag}: status ${audit.status} on ${want}`);
      if (/exit hodlmm/i.test(audit.recommendation) !== (want === "RED")) wrong.push(`${tag}: "${audit.recommendation}"`);
      if (reading.settling && /covers only|verified below/i.test(audit.recommendation)) wrong.push(`${tag}: "${audit.recommendation}"`);
      if (reading.settling && !audit.recommendation.includes("It cannot yet be told apart from a loss.")) wrong.push(`${tag}: settling not said as unproven: "${audit.recommendation}"`);
      if (!reading.settling && want !== "GREEN" && age < N && !/added back/.test(audit.recommendation)) wrong.push(`${tag}: the payout not said: "${audit.recommendation}"`);
      if (/not a finding that sBTC is short|explains? the gap|A withdrawal is settling/.test(audit.recommendation)) wrong.push(`${tag}: a cause the check never tested: "${audit.recommendation}"`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  test("payouts are counted across pages, inside the window only, and only what the signers' address itself paid", async () => {
    const full = Array.from({ length: 25 }, (_, i) => tx(DEC4.tip - Math.floor(i / 3), i === 3 ? 2_000_000_000 : 0));
    const older = [tx(DEC4.tip - 12, 8_200_000_000), tx(DEC4.tip - 12, 5_000_000_000, "bc1q-not-the-signers"), tx(DEC4.tip - N, 50_000_000_000)];
    const { asked, io } = recorded({
      supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip },
      txs: (_a, after) => ({ body: after === null ? full : after === full[24].txid ? older : [] }),
    });
    const reading = await por.readReserve(io);
    expect(reading.verified && reading.paid_out_btc).toBe(102);
    expect(reading.verified && reading.settling).toBe(true);
    expect(asked.filter((a) => a.startsWith("history"))).toEqual([`history ${LIVE} after null`, `history ${LIVE} after ${full[24].txid}`]);
  });

  test("a transaction listed twice is one payout: counted twice, 51 BTC would pass for the 102 that are short", async () => {
    // Half the gap paid out in the window. Listed once more on the next page, or again on its own page, it is still half.
    const payout = tx(DEC4.tip - 1, DEC4.payout / 2);
    const first = [...Array.from({ length: 24 }, () => tx(DEC4.tip, 0)), payout];
    const reads = (next: unknown[]) => recorded({
      supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip },
      txs: (_a, after) => ({ body: after === null ? first : after === payout.txid ? next : [] }),
    });
    for (const [name, next] of [["across two pages", [payout, tx(DEC4.tip - N, 0)]], ["twice more on one page", [payout, payout, tx(DEC4.tip - 2, 0), tx(DEC4.tip - N, 0)]]] as const) {
      const reading = await por.readReserve(reads([...next]).io);
      expect([name, reading.verified && reading.signal, reading.verified && reading.paid_out_btc]).toEqual([name, "RED", 51]);
    }
    // The first page itself twice on one page, the same.
    const doubled = await por.readReserve(recorded({
      supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip },
      txs: history(payout, payout),
    }).io);
    expect(doubled.verified && [doubled.signal, doubled.paid_out_btc]).toEqual(["RED", 51]);
    // A whole page given again is not the next page: reading on from it would get nowhere, so it is no reading.
    const level = Array.from({ length: 25 }, (_, i) => tx(DEC4.tip, i === 24 ? DEC4.payout / 2 : 0));
    const { asked, io } = recorded({
      supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip },
      txs: () => ({ body: level }),
    });
    const stuck = await por.readReserve(io);
    expect(stuck.verified ? "verified" : stuck.why).toBe(`mempool.space gave the same page of the history of the signers' address ${LIVE} twice`);
    expect(asked.filter((a) => a.startsWith("history")).length).toBe(2);
    // The flood's count is of transactions, each once.
    const flood = await por.readReserve(recorded({
      supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip },
      txs: (_a, after) => ({ body: Array.from({ length: 25 }, (_, i) => ({ ...tx(DEC4.tip, 0), txid: (i < 24 ? "a" : String(after ? +after[0] + 1 : 1)).repeat(64) })) }),
    }).io);
    expect(flood.verified && [flood.signal, flood.cut]).toEqual(["YELLOW", 9]);
  });

  test("a payout in the window's oldest block on the next page still counts: paging never stops one block early", async () => {
    // The first page ends exactly at the window's oldest block; the next page holds more of that block, then older.
    const from = DEC4.tip - N + 1;
    const first = [...Array.from({ length: 24 }, () => tx(DEC4.tip, 0)), tx(from, 2_000_000_000)];
    const next = [tx(from, 8_200_000_000), tx(from - 1, 50_000_000_000)];
    const { asked, io } = recorded({
      supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip },
      txs: (_a, after) => ({ body: after === null ? first : after === first[24].txid ? next : [] }),
    });
    const reading = await por.readReserve(io);
    expect(reading.verified && reading.paid_out_btc).toBe(102);
    expect(reading.verified && reading.signal).toBe("YELLOW");
    expect(asked.filter((a) => a.startsWith("history"))).toEqual([`history ${LIVE} after null`, `history ${LIVE} after ${first[24].txid}`]);
  });

  test("a balance at full backing never asks for the history, and a payout never turns a gap GREEN", async () => {
    const { asked, io } = recorded();
    expect((await por.readReserve(io)).verified).toBe(true);
    expect(asked.some((a) => a === "tip" || a.startsWith("history") || a === "Stacks' Bitcoin blocks" || a === "signer changes")).toBe(false);
    const short = recorded({ address: (a) => addressBody(satsFor(0.998), a), txs: history(tx(TIP, satsFor(0.5))) });
    const reading = await por.readReserve(short.io);
    expect(reading.verified && reading.signal).toBe("YELLOW");
    // Short, but holding more than half: when the signers took over decides nothing, so it is not asked.
    expect(short.asked).not.toContain("signer changes");
  });

  test("the class: any answer from the new reads that does not check is 'could not verify', never GREEN, never RED, never an exit", async () => {
    const page = (...txs: unknown[]) => history(...txs);
    const broken = (f: (t: ReturnType<typeof tx>) => unknown) => page(f(tx(DEC4.height, DEC4.payout)));
    const outOfOrder = Array.from({ length: 25 }, () => tx(DEC4.tip - 1, 0));
    const cases: [string, { tip?: Answer; txs?: (a: string, after: string | null) => Answer; blocks?: Answer }][] = [
      ["Stacks' Bitcoin blocks failed", { blocks: { failed: "HTTP 503" } }],
      ["Stacks' Bitcoin blocks throttled", { blocks: { failed: "throttled, HTTP 429" } }],
      ["Stacks' Bitcoin blocks not a list", { blocks: { body: { results: {} } } }],
      ["Stacks' Bitcoin blocks null", { blocks: { body: null } }],
      ["Stacks' Bitcoin blocks an empty list", { blocks: stacksBlocks([]) }],
      ["Stacks' Bitcoin blocks one short of the window", { blocks: stacksBlocks(Array.from({ length: N - 1 }, (_, i) => DEC4.tip - i)) }],
      ["Stacks' Bitcoin blocks not in order", { blocks: stacksBlocks([DEC4.tip - 1, DEC4.tip, ...Array.from({ length: 28 }, (_, i) => DEC4.tip - 2 - i)]) }],
      ["Stacks' Bitcoin blocks with one twice", { blocks: stacksBlocks([DEC4.tip, DEC4.tip, ...Array.from({ length: 28 }, (_, i) => DEC4.tip - 1 - i)]) }],
      ["Stacks' Bitcoin blocks as strings", { blocks: { body: { results: Array.from({ length: 30 }, (_, i) => ({ burn_block_height: String(DEC4.tip - i) })) } } }],
      ["Stacks' Bitcoin blocks with a null row", { blocks: { body: { results: [null] } } }],
      ["an input of the signers' own with no value", { txs: broken((t) => ({ ...t, vin: [{ prevout: { scriptpubkey_address: LIVE } }] })) }],
      ["the tip failed", { tip: { failed: "HTTP 503" } }],
      ["the tip throttled", { tip: { failed: "throttled, HTTP 429" } }],
      ["the tip as a string", { tip: { body: "978796" } }],
      ["the tip zero", { tip: { body: 0 } }],
      ["the tip not whole", { tip: { body: 978796.5 } }],
      ["the tip null", { tip: { body: null } }],
      ["the history failed", { txs: () => ({ failed: "HTTP 503" }) }],
      ["the history not found", { txs: () => ({ failed: "HTTP 404" }) }],
      ["the history not a list", { txs: () => ({ body: { txs: [] } }) }],
      ["a transaction not confirmed", { txs: broken((t) => ({ ...t, status: { confirmed: false } })) }],
      ["a transaction marked unconfirmed that carries a height", { txs: broken((t) => ({ ...t, status: { confirmed: false, block_height: DEC4.height } })) }],
      ["a transaction with no block height", { txs: broken((t) => ({ ...t, status: { confirmed: true } })) }],
      ["a transaction with no confirmed field at all", { txs: broken((t) => ({ ...t, status: { block_height: DEC4.height } })) }],
      ["a transaction id that is not one", { txs: broken((t) => ({ ...t, txid: "nope" })) }],
      ["an input that does not say what it spends", { txs: broken((t) => ({ ...t, vin: [{ txid: "x" }] })) }],
      ["an output value as a string", { txs: broken((t) => ({ ...t, vout: [{ scriptpubkey_address: RECIPIENT, value: "10200000000" }] })) }],
      ["an output value below zero", { txs: broken((t) => ({ ...t, vout: [{ scriptpubkey_address: RECIPIENT, value: -1 }] })) }],
      ["no outputs list", { txs: broken((t) => ({ ...t, vout: null })) }],
      ["a null transaction", { txs: page(null) }],
      ["a page out of order", { txs: page(tx(DEC4.height, DEC4.payout), tx(DEC4.tip, 0)) }],
      ["pages out of order", { txs: (_a, after) => ({ body: after === null ? outOfOrder : after === outOfOrder[24].txid ? [tx(DEC4.tip, DEC4.payout)] : [] }) }],
    ];
    const wrong: string[] = [];
    for (const [name, over] of cases) {
      const reading = await por.readReserve(recorded({ supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip }, ...over }).io);
      const audit = por.auditFrom(reading, peg, null, null);
      if (reading.verified) { wrong.push(`${name}: verified ${reading.signal}`); continue; }
      if (!/^mempool\.space|^Hiro\b/.test(reading.why)) wrong.push(`${name}: the reason "${reading.why}"`);
      if (audit.hodlmm_signal !== "DATA_UNAVAILABLE" || /exit hodlmm|\bRED\b/i.test(audit.recommendation)) wrong.push(`${name}: ${audit.hodlmm_signal} "${audit.recommendation}"`);
    }
    expect(wrong).toEqual([]);
  });

  test("the class: more transactions in the window than eight pages hold, whatever the gap: YELLOW, saying the payouts may not all be counted, never RED and never 'could not verify'", async () => {
    // Anyone can send the address 200 small payments in four hours. They hold a gap at YELLOW; they never hide it.
    const wrong: string[] = [];
    const S = 248_000_000_000;
    for (const held of [0, 0.2, 0.4999, 0.5, 0.9, 0.9949, 0.996, 0.9989]) for (const paidEach of [0, 100_000, S / 100]) for (const stall of [0, 10]) {
      const now = Math.round(S * held);
      const { asked, io } = recorded({
        supply: supplyOf(S), address: (a) => addressBody(now, a, S), tip: { body: DEC4.tip },
        blocks: stall ? stacksBlocks([DEC4.tip, ...Array.from({ length: 29 }, (_, i) => DEC4.tip - 1 - stall - i)]) : undefined,
        txs: (_a, after) => ({ body: Array.from({ length: 25 }, (_, i) => ({ ...tx(DEC4.tip, paidEach), txid: `${after ?? ""}${i}`.padStart(64, "0").slice(-64) })) }),
      });
      const reading = await por.readReserve(io);
      const audit = por.auditFrom(reading, peg, null, null);
      const tag = `${held * 100}% held, ${paidEach} paid out in each, ${stall} blocks stalled`;
      if (!reading.verified || reading.signal !== "YELLOW" || reading.cut !== 200) { wrong.push(`${tag}: ${JSON.stringify(reading)}`); continue; }
      if (reading.paid_out_btc !== paidEach * 200 / 1e8) wrong.push(`${tag}: paid out ${reading.paid_out_btc}`);
      if (audit.breakdown?.reserve_left_address !== held < 0.5) wrong.push(`${tag}: left ${audit.breakdown?.reserve_left_address}`);
      const span = stall ? "in the last 34 Bitcoin blocks (no Stacks block was reported for at least 10 of them, and no withdrawal can finish without one)" : "in the last 24 Bitcoin blocks";
      const says = `(${(held * 100).toFixed(2)}%). Its newest 200 transactions are all ${span}, and this check reads no more than those, so what it paid out may not all be counted (${por.reserveAmount(paidEach * 200 / 1e8)} BTC in the ones read). `
        + `Until fewer reach it, this check cannot tell a loss from a withdrawal still settling${held < 0.5 ? " or the signers moving the reserve" : ""}. Anyone can add to them with small payments, so a gap that lasts may be a loss.`;
      if (!audit.recommendation.includes(says)) wrong.push(`${tag}: "${audit.recommendation}"`);
      if (/exit hodlmm|\bRED\b|could not verify|no longer count/i.test(audit.recommendation) || !audit.recommendation.includes("Do not add HODLMM liquidity while it reads YELLOW.")) wrong.push(`${tag}: "${audit.recommendation}"`);
      if (asked.filter((a) => a.startsWith("history")).length !== 8) wrong.push(`${tag}: ${asked.length} reads`);
    }
    expect(wrong).toEqual([]);
    // One fewer page of them, and the history is whole: what it holds decides again.
    const whole = await por.readReserve(recorded({
      supply: supplyOf(S), address: (a) => addressBody(S * 0.9, a), tip: { body: DEC4.tip },
      txs: (_a, after) => ({ body: after === "7".repeat(64) ? [tx(1, 0)] : Array.from({ length: 25 }, (_, i) => ({ ...tx(DEC4.tip, 0), txid: (i === 24 ? String(after ? +after[0] + 1 : 1) : "a").repeat(64) })) }),
    }).io);
    expect(whole.verified && [whole.signal, whole.cut]).toEqual(["RED", null]);
  });

  test("a tip or history read that throws is a read that failed: 'could not verify', with the error, never a crash", async () => {
    for (const which of ["tipHeight", "addressTxs", "stacksBurnBlocks"] as const) {
      const { io } = recorded({ supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip }, txs: history(tx(DEC4.height, DEC4.payout)) });
      io[which] = async () => { throw new Error("socket hang up"); };
      const reading = await por.readReserve(io);
      expect(reading.verified).toBe(false);
      if (!reading.verified) expect(reading.why).toMatch(/^(?:mempool\.space did not give|Hiro did not say) .*\(socket hang up\)$/);
    }
  });

  test("the live reads, below full backing, ask mempool.space's tip and the address's history and Hiro's Bitcoin blocks, and nothing else new", async () => {
    const urls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      urls.push(url.replace(/^https:\/\/[^/]+/, ""));
      if (url.endsWith("/sbtc-registry/get-current-signer-data")) return Response.json(REC.signer_data);
      if (url.endsWith("/sbtc-token/get-total-supply")) return Response.json({ okay: true, result: "0x0701" + DEC4.supply.toString(16).padStart(32, "0") });
      if (url.endsWith(`/address/${LIVE}`)) return Response.json(addressBody(DEC4.balance).body);
      if (url.endsWith("/blocks/tip/height")) return new Response(String(DEC4.tip));
      if (url.includes("/extended/v2/burn-blocks")) return Response.json(keptUp(DEC4.tip).body);
      if (url.endsWith(`/address/${LIVE}/txs/chain`)) return Response.json([tx(DEC4.height, DEC4.payout), tx(978_700, 0)]);
      return new Response("not here", { status: 404 });
    }) as typeof fetch;
    let audit: Awaited<ReturnType<typeof por.runAudit>>;
    try {
      const noPeg = async () => por.pegReading({ failed: "not asked" }, { failed: "not asked" }, NOW_S);
      audit = await por.runAudit(80, { peg: noPeg, fees: async () => null, heights: async () => null });
    } finally {
      globalThis.fetch = original;
    }
    expect(audit.hodlmm_signal).toBe("YELLOW");
    expect(audit.recommendation).toContain("which is what a withdrawal still settling looks like");
    expect(urls.sort()).toEqual([
      `/api/address/${LIVE}`,
      `/api/address/${LIVE}/txs/chain`,
      "/api/blocks/tip/height",
      "/extended/v2/burn-blocks?limit=30",
      "/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-registry/get-current-signer-data",
      "/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-token/get-total-supply",
    ]);
  });
});

/**
 * More than half gone. The registry names a new signers' address before their sweep reaches it, so a nearly empty address
 * is usually one still being filled. It is a loss only when the reserve is known to have reached the address: it received
 * at least half the supply in all, and its signers were in charge once only.
 */
describe("an address holding under half: a loss when the reserve had reached it, never when it is still being filled", () => {
  const peg = por.pegReading({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);
  const S = 248_000_000_000;
  const MINE = { keys: KEYS, threshold: 8 };
  const OTHER = { keys: TESTNET_KEYS, threshold: 11 };
  const THIRD = { keys: TESTNET_KEYS.slice(0, 14), threshold: 10 };
  const OLD = por.signersAddress(OTHER);
  /** The signers' address holds `sats` and has received `received`; the address of the signers before them, `before`. */
  const at = (sats: number, tip: number, over: Parameters<typeof recorded>[0] & { received?: number; before?: [number, number] } = {}) =>
    recorded({
      supply: supplyOf(S), tip: { body: tip },
      address: (a) => (a === OLD ? (over.before ? addressBody(over.before[0], a, over.before[1]) : { failed: "HTTP 400" }) : addressBody(sats, a, over.received ?? S)),
      ...over,
    });
  const changes = (...rows: unknown[]) => (skip: number): Answer => changesPage(rows, skip);
  const failedCall = { tx: { tx_status: "abort_by_response", canonical: true, burn_block_height: 979_050, tx_type: "contract_call", contract_call: { contract_id: por.RESERVE_SIGNERS, function_name: "rotate-keys-wrapper", function_args: [] } } };
  const FILLING = /under half(?:, and the address the signers used before it, bc1p\w+, holds [\d,.]+ BTC)?\. An address looks like that while the signers are still moving the reserve to it, so it is not read either way$/;

  test("everything gone, three blocks ago: YELLOW, said as not yet told apart from a loss, never as nothing found", async () => {
    const { asked, io } = at(0, 979_003, { txs: history(tx(979_000, S, LIVE, 0)) });
    const reading = await por.readReserve(io);
    expect(reading.verified && [reading.signal, reading.since_block]).toEqual(["YELLOW", TOOK_OVER]);
    // The proof needs one more read than any other gap: when the signers changed.
    expect(asked.slice(2)).toEqual([`address ${LIVE}`, "signer changes", "tip", "Stacks' Bitcoin blocks", `history ${LIVE} after null`]);
    const audit = por.auditFrom(reading, peg, null, null);
    expect(audit.status).toBe("warning");
    expect(audit.reserve_ratio).toBe(0);
    expect(audit.breakdown?.reserve_left_address).toBe(true);
    expect(audit.recommendation).toContain("holds 0 BTC against 2,480 sBTC in circulation (0.00%), and it paid out 2,480 BTC in the last 24 Bitcoin blocks");
    expect(audit.recommendation).toContain("the signers moving the reserve to a new address, looks like. It cannot yet be told apart from a loss.");
    expect(audit.recommendation).toContain("Do not add HODLMM liquidity");
    expect(audit.recommendation).not.toMatch(/exit hodlmm/i);
  });

  test("still gone once the payout is older than the window: RED, saying the reserve had reached the address, and no advice to exit, since it may only have moved", async () => {
    const reading = await por.readReserve(at(0, 979_000 + N, { txs: history(tx(979_000, S, LIVE, 0)) }).io);
    const audit = por.auditFrom(reading, peg, null, null);
    expect(audit.hodlmm_signal).toBe("RED");
    expect(audit.status).toBe("critical");
    expect(audit.breakdown?.reserve_left_address).toBe(true);
    expect(audit.recommendation).toContain("over half of the bitcoin behind sBTC is missing: the signers' address");
    expect(audit.recommendation).toContain("sBTC in circulation (0.00%), with no payout in the last 24 Bitcoin blocks to explain it. It held the reserve under these signers, in charge since Bitcoin block 978000, so it is not one still being filled");
    // The one thing it cannot rule out, said: the signers moved it to a kind of address this check does not know.
    expect(audit.recommendation).toContain("Either the bitcoin is gone, or the signers now keep it at a kind of address this check does not know");
    // So it does not send anybody out on it, as this check did in October 2026 when they moved it that way.
    expect(audit.recommendation).toEndWith("Do not add HODLMM liquidity. This check cannot tell which, so on its own it is not a reason to exit: look for word from sBTC on where its reserve is.");
    expect(audit.recommendation).not.toMatch(/exit hodlmm|pause operations/i);
    // Any other gap is not this: the field says so, and it is bitcoin found short, so the advice is to exit.
    const short = por.auditFrom(await por.readReserve(at(Math.round(S * 0.9), 979_000).io), peg, null, null);
    expect([short.hodlmm_signal, short.breakdown?.reserve_left_address]).toEqual(["RED", false]);
    expect(short.recommendation).toEndWith("Exit HODLMM bins and pause operations.");
  });

  test("under half, with payouts that cover all but a little: YELLOW, said as settling or moving, never as over half missing", async () => {
    // 99.7% covered: too little for the whole gap, enough that it is not RED.
    const reading = await por.readReserve(at(0, 979_003, { txs: history(tx(979_000, Math.round(S * 0.997), LIVE, 0)) }).io);
    expect(reading.verified && [reading.signal, reading.settling, reading.since_block]).toEqual(["YELLOW", false, TOOK_OVER]);
    const audit = por.auditFrom(reading, peg, null, null);
    expect(audit.recommendation).toContain("a very large withdrawal still settling, or the signers moving the reserve to a new address, looks like. It cannot yet be told apart from a loss.");
    expect(audit.recommendation).not.toMatch(/is missing|the bitcoin is gone/);
  });

  test("the class: how much left, how long ago, and how many small payments came after: the alarm never lapses, and RED only once the window's payouts no longer cover it", async () => {
    const wrong: string[] = [];
    const tip = 979_500;
    for (const left of [0, 0.1, 0.3, 0.4999]) for (const age of [0, 1, N - 1, N, 300, 1400]) for (const dust of [0, 1, 40, 5000]) {
      if (dust > 0 && age === 0) continue;
      const now = Math.round(S * left);
      // Paid out, all but this share, `age` blocks ago; then `dust` small deposits spread over the blocks since. Newest first.
      const heightOf = (i: number) => tip - Math.floor((i * age) / dust);
      const page = (from: number) => Array.from({ length: Math.max(0, Math.min(25, dust + 2 - from)) }, (_, k) => {
        const i = from + k;
        const t = i < dust ? tx(heightOf(i), 0, "bc1q-a-depositor", 1_000) : i === dust ? tx(tip - age, S - now, LIVE, now) : longAgo;
        return { ...t, txid: i.toString(16).padStart(64, "0") };
      });
      const reads = at(now, tip, { txs: (_a, after) => ({ body: page(after === null ? 0 : parseInt(after, 16) + 1) }), received: S + now });
      const reading = await por.readReserve(reads.io);
      const tag = `${left * 100}% left, payout ${age} blocks ago, ${dust} deposits since`;
      // So many payments inside the window that they do not fit in eight pages hold it at YELLOW, and no better.
      const flooded = dust === 5000 && (age < N ? dust : Math.floor((dust * N) / age)) >= 200;
      if (!reading.verified) { wrong.push(`${tag}: not verified, ${reading.why}`); continue; }
      const audit = por.auditFrom(reading, peg, null, null);
      const want = age < N || flooded ? "YELLOW" : "RED";
      if ((reading.cut !== null) !== flooded) wrong.push(`${tag}: cut ${reading.cut}`);
      if (reading.signal !== want) wrong.push(`${tag}: ${reading.signal}, want ${want}`);
      if (reading.since_block !== TOOK_OVER) wrong.push(`${tag}: since ${reading.since_block}`);
      if (/exit hodlmm/i.test(audit.recommendation) || /not a reason to exit/.test(audit.recommendation) !== (want === "RED")) wrong.push(`${tag}: "${audit.recommendation}"`);
    }
    expect(wrong).toEqual([]);
  });

  test("an address the reserve has not reached is not read: empty, dust, or received less than half, however old its signers", async () => {
    const wrong: string[] = [];
    for (const [sats, received] of [[0, 0], [546, 546], [S * 0.4, S * 0.4], [1_000_000, Math.round(S * 0.4999)]] as const) {
      const { asked, io } = at(sats, 979_100, { received, txs: history(tx(979_000, received - sats, LIVE, sats)) });
      const reading = await por.readReserve(io);
      const audit = por.auditFrom(reading, peg, null, null);
      if (reading.verified || !FILLING.test(reading.why)) wrong.push(`${sats} of ${received}: ${JSON.stringify(reading)}`);
      if (/exit hodlmm|\bRED\b/i.test(audit.recommendation)) wrong.push(`${sats} of ${received}: "${audit.recommendation}"`);
      if (asked.some((a) => a.startsWith("history"))) wrong.push(`${sats} of ${received}: its history was read for nothing`);
    }
    expect(wrong).toEqual([]);
    // Exactly half received is enough, as exactly half held is.
    const half = await por.readReserve(at(0, 979_100, { received: S / 2, txs: history(tx(979_000, S / 2, LIVE, 0)) }).io);
    expect(half.verified && half.signal).toBe("RED");
  });

  test("while the reserve moves, the address before says where it is; at neither address, that is said, and still never RED", async () => {
    const since = changes(signerChange(MINE, 979_000), signerChange(OTHER, 960_000));
    const why = async (before: [number, number] | undefined, over: Parameters<typeof at>[2] = {}) => {
      const { asked, io } = at(0, 979_100, { received: 0, changes: since, before, ...over });
      const reading = await por.readReserve(io);
      const said = por.auditFrom(reading, peg, null, null);
      expect([reading.verified, said.hodlmm_signal, /exit hodlmm|\bRED\b/i.test(said.recommendation)]).toEqual([false, "DATA_UNAVAILABLE", false]);
      return { asked, why: reading.verified ? "" : reading.why };
    };
    const moving = await why([S, S * 9]);
    expect(moving.why).toBe(`the signers' address ${LIVE} holds 0 BTC against 2,480 sBTC in circulation, under half, and the address the signers used before it, ${OLD}, holds 2,480 BTC. An address looks like that while the signers are still moving the reserve to it, so it is not read either way`);
    expect(moving.asked).toContain(`address ${OLD}`);
    const neither = await why([1_200, S * 9]);
    expect(neither.why).toContain(`under half, and so does the one before it: the address the signers used before it, ${OLD}, holds 0.000012 BTC. It can look like that for a short while as the signers move the reserve. If it goes on, the reserve is gone or the signers keep it at a kind of address this check does not know`);
    // The one before never held it either (two changes close together), or did not answer, or cannot be derived, or there is none.
    for (const plain of [
      await why([0, 0]), await why(undefined), await why([S, S], { changes: changes(signerChange(MINE, 979_000)) }),
      await why([S, S], { changes: changes(signerChange(MINE, 979_000), signerChange({ keys: [KEYS[0], KEYS[0]], threshold: 1 }, 960_000)) }),
    ]) {
      expect(plain.why).toMatch(FILLING);
      expect(plain.why).not.toContain("used before it");
    }
  });

  test("signers that came back find their address emptied by their own last sweep: what it received before proves nothing", async () => {
    const swept = history(tx(979_050, 0, "bc1q-old-signers", 10_000_000), tx(978_504, S, LIVE, 0));
    const read = async (...rows: unknown[]) => por.readReserve(at(10_000_000, 979_100, { txs: swept, received: S + 10_000_000, changes: changes(...rows), before: [S, S] }).io);
    const back = await read(signerChange(MINE, 979_040), signerChange(OTHER, 978_500), signerChange(MINE, TOOK_OVER));
    expect(!back.verified && back.why).toMatch(FILLING);
    expect(!back.verified && back.why).toContain(`${OLD}, holds 2,480 BTC`);
    // However far back they were in charge before.
    expect((await read(signerChange(MINE, 979_040), signerChange(OTHER, 978_500), signerChange(THIRD, 978_400), signerChange(MINE, TOOK_OVER))).verified).toBe(false);
    // The same address when they never left is the loss it looks like.
    const lost = await read(signerChange(OTHER, 978_600, { tx_status: "abort_by_response" }), signerChange(OTHER, 978_500, { canonical: false }), signerChange(MINE, TOOK_OVER), signerChange(OTHER, 960_000));
    expect(lost.verified && [lost.signal, lost.since_block]).toEqual(["RED", TOOK_OVER]);
    // Put in place again, unchanged: they have been there since the first of the two.
    const same = await read(signerChange({ keys: [...KEYS].reverse(), threshold: 8 }, 979_040), signerChange(MINE, TOOK_OVER), signerChange(OTHER, 960_000));
    expect(same.verified && [same.signal, same.since_block]).toEqual(["RED", TOOK_OVER]);
    // With no other set ever in place, too: the oldest change is when they took over.
    const only = await read(signerChange(MINE, 979_040), signerChange(MINE, 978_500), signerChange(MINE, TOOK_OVER));
    expect(only.verified && [only.signal, only.since_block]).toEqual(["RED", TOOK_OVER]);
    // The same keys with another number that must sign is another address, so another set.
    expect((await read(signerChange(MINE, 979_040), signerChange({ keys: KEYS, threshold: 7 }, 978_500), signerChange(MINE, TOOK_OVER))).verified).toBe(false);
    const other = await read(signerChange(MINE, 979_040), signerChange({ keys: KEYS, threshold: 7 }, 978_500));
    expect(other.verified && other.since_block).toBe(979_040);
  });

  test("a missing reserve with part of it still at the address says so, since the one move of that kind left none behind; with nothing or dust there, it does not", async () => {
    const PART = "so it is not one still being filled. Some is still there; when the signers moved it in October 2026 they left none. Either the rest is gone, or the signers now keep it at a kind of address this check does not know.";
    const GONE = "so it is not one still being filled. Either the bitcoin is gone, or the signers now keep it at a kind of address this check does not know.";
    const wrong: string[] = [];
    for (const left of [0, 0.0001, 0.0099, 0.01, 0.3, 0.4999]) {
      const now = Math.round(S * left);
      const reading = await por.readReserve(at(now, 979_000 + N, { txs: history(tx(979_000, S - now, LIVE, now)) }).io);
      const said = por.auditFrom(reading, peg, null, null).recommendation;
      const tag = `${left * 100}% left`;
      if (!reading.verified || reading.signal !== "RED" || reading.since_block === null) { wrong.push(`${tag}: ${JSON.stringify(reading)}`); continue; }
      if (!said.includes(left >= por.RESERVE_PART_LEFT ? PART : GONE)) wrong.push(`${tag}: "${said}"`);
      // Either way it is still not advice to leave, and still says what the check cannot tell.
      if (/exit hodlmm|pause operations/i.test(said) || !said.endsWith("on its own it is not a reason to exit: look for word from sBTC on where its reserve is.")) wrong.push(`${tag}: "${said}"`);
    }
    expect(wrong).toEqual([]);
    // While payouts in the window still cover it, it is YELLOW and nothing is said to be missing, so nothing about a part either.
    const settling = por.auditFrom(await por.readReserve(at(Math.round(S * 0.3), 979_003, { txs: history(tx(979_000, Math.round(S * 0.7), LIVE, Math.round(S * 0.3))) }).io), peg, null, null);
    expect([settling.hodlmm_signal, /Some is still there|the rest is gone/.test(settling.recommendation)]).toEqual(["YELLOW", false]);
  });

  test("a list too long to read says the skill needs updating at the first page that shows it, whatever a later page would do", async () => {
    const gone = history(tx(979_000, S, LIVE, 0));
    // A later page that would fail cannot turn "needs updating" into "run the check again later": it is never asked for.
    const long = [...Array.from({ length: 300 }, () => failedCall), signerChange(MINE, 978_900)];
    const failing = at(0, 979_100, { txs: gone, changes: (skip) => (skip === 0 ? changesPage(long, 0) : { failed: "HTTP 503" }) });
    const outgrown = await por.readReserve(failing.io);
    expect([outgrown.verified, !outgrown.verified && outgrown.needs_update, failing.asked.filter((a) => a.startsWith("signer changes"))]).toEqual([false, true, ["signer changes"]]);
    expect(por.auditFrom(outgrown, peg, null, null).recommendation).toEndWith("this skill needs updating. This is not a finding that sBTC is unbacked, and nothing here says to exit. Do not add HODLMM liquidity on this reading.");
    // A list that passes 200 between two pages says so at the page that shows it.
    const full = [...Array.from({ length: 198 }, () => failedCall), signerChange(MINE, 978_900), signerChange(OTHER, 978_500)];
    const grew = await por.readReserve(at(0, 979_100, { txs: gone, changes: (skip) => changesPage(skip === 0 ? full : [failedCall, ...full], skip) }).io);
    expect([grew.verified, !grew.verified && grew.needs_update, !grew.verified && /lists 201 transactions/.test(grew.why)]).toEqual([false, true, true]);
  });

  test("failed calls ahead of the change that matters are read past, up to four pages of 50; more than that is said as what it is", async () => {
    const gone = history(tx(979_000, S, LIVE, 0));
    const wrong: string[] = [];
    for (const failed of [1, 20, 49, 50, 51, 199, 200, 5000]) for (const wasBefore of [false, true]) {
      const rows = [...Array.from({ length: failed }, () => failedCall), signerChange(MINE, 978_900), signerChange(OTHER, 978_500), ...(wasBefore ? [signerChange(MINE, TOOK_OVER)] : [])];
      const { asked, io } = at(0, 979_100, { txs: gone, changes: changes(...rows) });
      const reading = await por.readReserve(io);
      const tag = `${failed} failed calls${wasBefore ? ", in charge before" : ""}`;
      const pages = asked.filter((a) => a.startsWith("signer changes")).length;
      // A list too long to read says so on its first page, so no later page is asked for.
      if (pages !== (rows.length > 200 ? 1 : Math.ceil(rows.length / 50))) wrong.push(`${tag}: ${pages} pages`);
      const said = por.auditFrom(reading, peg, null, null).recommendation;
      if (rows.length > 200) {
        // The list only grows, so reading again can never succeed: said as that, and nobody is told to try later.
        if (reading.verified || reading.needs_update !== true || !reading.why.endsWith(`whether it held the reserve before could not be checked: sBTC's signers contract lists ${rows.length} transactions, and this check reads no more than 200. Reading again will not change that: this skill needs updating`)) wrong.push(`${tag}: ${JSON.stringify(reading)}`);
        if (/again later|try again/i.test(said) || !said.endsWith("this skill needs updating. This is not a finding that sBTC is unbacked, and nothing here says to exit. Do not add HODLMM liquidity on this reading.")) wrong.push(`${tag}: "${said}"`);
      } else if (reading.verified === wasBefore) wrong.push(`${tag}: ${JSON.stringify(reading)}`);
      // Every other reason is one a later read can cure, and says so.
      else if (!reading.verified && (reading.needs_update !== undefined || !said.endsWith("Do not add HODLMM liquidity on this reading; run the check again later."))) wrong.push(`${tag}: "${said}"`);
    }
    expect(wrong).toEqual([]);
    // A change that lands between two pages moves every row down by one: read twice, never missed.
    const rows = [...Array.from({ length: 60 }, () => failedCall), signerChange(MINE, 978_900), signerChange(OTHER, 978_500)];
    const moved = await por.readReserve(at(0, 979_100, { txs: gone, changes: (skip) => changesPage(skip === 0 ? rows : [failedCall, ...rows], skip) }).io);
    expect(moved.verified && [moved.signal, moved.since_block]).toEqual(["RED", 978_900]);
  });

  test("the class: any answer about the signers' changes or the history that does not check is 'could not verify', with why, never RED", async () => {
    const gone = history(tx(979_000, S, LIVE, 0));
    const row = signerChange(MINE, TOOK_OVER);
    const args = row.tx.contract_call.function_args;
    const withArgs = (function_args: unknown) => changes({ tx: { ...row.tx, contract_call: { ...row.tx.contract_call, function_args } } });
    const cases: [string, Parameters<typeof recorded>[0]][] = [
      ["the changes failed", { changes: { failed: "HTTP 503" } }],
      ["the changes throttled", { changes: { failed: "throttled, HTTP 429" } }],
      ["the changes not a list", { changes: { body: { results: null, total: 0 } } }],
      ["no changes listed", { changes: changes() }],
      ["a null row", { changes: changes(null) }],
      ["no total", { changes: { body: { results: [row] } } }],
      ["a total that is not a number", { changes: { body: { results: [row], total: "1" } } }],
      ["fewer rows than the total says", { changes: { body: { results: [row], total: 2 } } }],
      ["more rows than the total says", { changes: { body: { results: [row, row], total: 1 } } }],
      ["a second page that failed", { changes: (skip) => (skip === 0 ? changesPage([row, ...Array.from({ length: 59 }, () => failedCall)]) : { failed: "HTTP 503" }) }],
      ["the newest change another set's", { changes: changes(signerChange(OTHER, 978_900), row) }],
      ["the change's height a string", { changes: changes({ tx: { ...row.tx, burn_block_height: "978000" } }) }],
      ["the changes out of order", { changes: changes(row, signerChange(MINE, TOOK_OVER + 1)) }],
      ["the change with no arguments", { changes: withArgs(undefined) }],
      ["the change with one argument", { changes: withArgs([args[0]]) }],
      ["the keys not a list", { changes: withArgs([args[2], args[1], args[2]]) }],
      ["the threshold not a number", { changes: withArgs([args[0], args[1], args[1]]) }],
      ["the keys cut short", { changes: withArgs([{ hex: args[0].hex.slice(0, -4) }, args[1], args[2]]) }],
      ["a call to another contract", { changes: changes({ tx: { ...row.tx, contract_call: { ...row.tx.contract_call, contract_id: "SP000000000000000000002Q6VF78.pox" } } }) }],
      ["another function", { changes: changes({ tx: { ...row.tx, contract_call: { ...row.tx.contract_call, function_name: "update-protocol-contract-wrapper" } } }) }],
      ["Stacks' Bitcoin blocks failed", { blocks: { failed: "HTTP 503" } }],
      ["the history failed", { txs: () => ({ failed: "HTTP 503" }) }],
      ["an empty history of an address that has one", { txs: () => ({ body: [] }) }],
      ["an empty history of an address that does not say how many it has", {
        address: (a) => ({ body: { address: a, chain_stats: { funded_txo_sum: S, spent_txo_sum: S } } }), txs: () => ({ body: [] }),
      }],
      ["a history that ends short of the count", { txs: (_a, after) => ({ body: after === null ? [tx(979_099, 0, "bc1q-a-depositor", 5)] : [] }) }],
    ];
    const wrong: string[] = [];
    for (const [name, over] of cases) {
      const reading = await por.readReserve(at(0, 979_100, { txs: gone, ...over }).io);
      const audit = por.auditFrom(reading, peg, null, null);
      if (reading.verified) { wrong.push(`${name}: verified ${reading.signal}`); continue; }
      const about = over?.changes
        ? /^the signers' address bc1p\w+ holds 0 BTC against 2,480 sBTC in circulation, under half, and whether it held the reserve before could not be checked: (?:Hiro|the newest change of sBTC's signers)/
        : /^(?:Hiro|mempool\.space|the signers' address)/;
      if (!about.test(reading.why)) wrong.push(`${name}: "${reading.why}"`);
      if (audit.hodlmm_signal !== "DATA_UNAVAILABLE" || /exit hodlmm|\bRED\b/i.test(audit.recommendation)) wrong.push(`${name}: "${audit.recommendation}"`);
    }
    // The same address with every answer clean is RED, so each case above fails for its own fault.
    const clean = await por.readReserve(at(0, 979_100, { txs: gone }).io);
    if (!clean.verified || clean.signal !== "RED") wrong.push("the clean answers do not read RED");
    expect(wrong).toEqual([]);
  });

  test("the reading itself holds the rule: under half without the block its signers took over at is not one, and that block is named on no other reading", () => {
    const window = { from: 979_077, blocks: 24, stalled: 0 };
    const none = por.reserveReading(LIVE, 0, 2480, { window, paid: S, cut: null }, null);
    expect(!none.verified && none.why).toMatch(FILLING);
    const known = por.reserveReading(LIVE, 0, 2480, { window, paid: 0, cut: null }, TOOK_OVER);
    expect(known.verified && [known.signal, known.since_block]).toEqual(["RED", TOOK_OVER]);
    const short = por.reserveReading(LIVE, S * 0.9, 2480, { window, paid: 0, cut: null }, TOOK_OVER);
    expect(short.verified && [short.signal, short.since_block]).toEqual(["RED", null]);
    // Payouts that could not all be counted are no proof either way: still not a reading without that block.
    const flooded = por.reserveReading(LIVE, 0, 2480, { window, paid: 0, cut: 200 }, null);
    expect(!flooded.verified && flooded.why).toMatch(FILLING);
  });

  test("a new address whose whole history is inside the window is read to its end, and a miner's reward paid to it is only a deposit", async () => {
    const all = [
      { ...tx(979_099, 0), vin: [{ is_coinbase: true, prevout: null }], vout: [{ scriptpubkey_address: LIVE, value: 5_000 }] },
      tx(979_098, S, LIVE, 0),
    ];
    const reading = await por.readReserve(at(5_000, 979_100, { txs: (_a, after) => ({ body: after === null ? all : [] }) }).io);
    expect(reading.verified && [reading.signal, reading.paid_out_btc]).toEqual(["YELLOW", 2480]);
    // A reward spends nothing, but an input that names nothing beside another is not one.
    const mixed = [{ ...all[0], vin: [{ is_coinbase: true, prevout: null }, all[1].vin[0]] }, all[1]];
    expect((await por.readReserve(at(5_000, 979_100, { txs: (_a, after) => ({ body: after === null ? mixed : [] }) }).io)).verified).toBe(false);
  });

  test("the real answers of 26 December: today's signers since 21 December, and the address their predecessors emptied on 16 December", async () => {
    const set = por.parseSignerSet({ body: DEC26.signer_data });
    if ("why" in set) throw new Error(set.why);
    expect([set.keys.length, set.threshold]).toEqual([15, 11]);
    expect(por.signersAddress(set)).toBe("bc1prteug0t2rlvm8ynl8gdrtzp6gz2wc5ptw6h4fgc55rczg7e9fp3qjxy0sm");
    const listed = por.parseSignerChanges({ body: DEC26.signer_changes }, 0);
    if ("why" in listed) throw new Error(listed.why);
    // Eleven transactions: ten changes, all successful, and the contract's own deployment.
    expect([listed.changes.length, listed.total]).toEqual([10, 11]);
    const took = por.signersTookOver(listed.changes, set);
    if ("why" in took) throw new Error(took.why);
    expect([took.since, took.returned, took.before && por.signersAddress(took.before)]).toEqual([981_095, false, por.signersAddress(listed.changes[1].set)]);
    const blocks = por.parseStacksBurnBlocks({ body: DEC26.stacks_blocks });
    expect("heights" in blocks && por.settlingWindow(DEC26.tip, blocks.heights)).toEqual({ from: 981_642, blocks: 24, stalled: 0 });

    // 16 December, between the registry's change (block 980,431) and the sweep (980,435): the new address holds nothing.
    const later = DEC26.signer_changes.results;
    const old = DEC26.old_address_history;
    const oldSet = { body: REC.signer_data };
    const moving = recorded({
      address: (a) => (a === LIVE ? addressBody(113_810_892_742, a, 1_075_125_853_447_347) : addressBody(0, a, 0)),
      tip: { body: 980_433 }, changes: changes(...later.slice(1)), signers: signerData(keysOf(later[1]), BigInt(thresholdOf(later[1]))),
    });
    const during = await por.readReserve(moving.io);
    expect(during.verified).toBe(false);
    if (!during.verified) expect(during.why).toContain(`the address the signers used before it, ${LIVE}, holds 1,138.10892742 BTC. An address looks like that while the signers are still moving the reserve to it`);

    // The old address, had its signers still been in charge: what left it is seen, and only for the window's 24 blocks as a move.
    const swept = (tip: number, changed: unknown[]) => recorded({
      signers: oldSet, address: (a) => ({ body: { ...DEC26.old_address, address: a } }), tip: { body: tip },
      changes: changes(...changed), txs: history(...old),
    });
    const soon = await por.readReserve(swept(980_440, later.slice(2)).io);
    expect(soon.verified && soon.signal).toBe("YELLOW");
    const after = await por.readReserve(swept(980_644, later.slice(2)).io);
    expect(after.verified && [after.signal, after.since_block]).toEqual(["RED", 971_288]);
    // With the change that really happened, the registry's answer and the newest change are not the same signers.
    const real = await por.readReserve(swept(980_644, later.slice(1)).io);
    expect(real.verified).toBe(false);
    if (!real.verified) expect(real.why).toContain("the newest change of sBTC's signers Hiro lists is not the set the registry names");
  });
});

/** A withdrawal finishes on Stacks, so Bitcoin blocks that pass while Stacks is stopped do not use up its time. */
describe("the settling window while Stacks is stopped", () => {
  const peg = por.pegReading({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);
  const run = (from: number, n: number) => Array.from({ length: n }, (_, i) => from - i);

  /** The rule written the long way: every Bitcoin block from the tip down, the long runs without a Stacks block struck out. */
  function byHand(tip: number, heights: number[]): { from: number; blocks: number; stalled: number } | null {
    const made = new Set(heights);
    const oldest = heights[heights.length - 1] ?? Infinity;
    let counted = 0;
    let stalled = 0;
    for (let h = tip; h >= oldest;) {
      if (made.has(h)) { if (++counted === N) return { from: h, blocks: tip - h + 1, stalled }; h--; continue; }
      let empty = 0;
      while (h - empty >= oldest && !made.has(h - empty)) empty++;
      if (empty > por.RESERVE_STALL_BLOCKS) { stalled += empty; h -= empty; continue; }
      for (let i = 0; i < empty; i++, h--) if (++counted === N) return { from: h, blocks: tip - h + 1, stalled };
    }
    return null;
  }

  test("the class: gaps of every length, anywhere, during the stall and after it, against the rule written the long way", () => {
    const wrong: string[] = [];
    // The same made-up numbers on every run.
    let roll = 7;
    const next = (n: number) => { roll = (roll * 1103515245 + 12345) % 2147483648; return Math.floor((roll / 2147483648) * n); };
    for (let round = 0; round < 3000; round++) {
      const tip = 979_000;
      const heights: number[] = [];
      let h = tip + 1 - next(2) * next(20);
      for (let i = 0; i < 30; i++) { h -= 1 + (next(4) === 0 ? next(3) : 0) + (next(25) === 0 ? next(40) : 0); heights.push(h); }
      // Hiro is sometimes a block or more ahead of mempool.space.
      if (heights[0] === tip) for (let ahead = next(4); ahead > 0; ahead--) heights.splice(0, 0, heights[0] + 1);
      const got = por.settlingWindow(tip, heights);
      const want = byHand(tip, heights.filter((x) => x <= tip));
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${heights.join()}: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  });

  test("ordinary blocks with no Stacks block, up to six in a row, never widen it; seven do", () => {
    const every = run(979_000, 30);
    expect(por.settlingWindow(979_000, every)).toEqual({ from: 978_977, blocks: 24, stalled: 0 });
    expect(por.settlingWindow(979_000, [979_000, ...run(978_993, 29)])).toEqual({ from: 978_977, blocks: 24, stalled: 0 });
    expect(por.settlingWindow(979_000, [979_000, ...run(978_992, 29)])).toEqual({ from: 978_970, blocks: 31, stalled: 7 });
    expect(por.settlingWindow(979_000, run(978_990, 30))).toEqual({ from: 978_967, blocks: 34, stalled: 10 });
    // Hiro nine blocks ahead, with the stall above mempool.space's tip: it is not in this window at all.
    expect(por.settlingWindow(979_000, [979_009, ...every])).toEqual({ from: 978_977, blocks: 24, stalled: 0 });
  });

  test("two withdrawals paid out, then Stacks stops for 60 Bitcoin blocks: YELLOW throughout and for as long after, with the stop said; then RED", async () => {
    const wrong: string[] = [];
    const paidAt = DEC4.height;
    const stop = paidAt + 2;
    const back = stop + 61;
    for (const tip of [stop, stop + 5, stop + 7, stop + 30, stop + 60, back, back + 20, back + 21, back + 22, back + 40]) {
      const made = [...run(tip, Math.max(0, tip - back + 1)), ...run(stop, 40)].slice(0, 30);
      const reading = await por.readReserve(recorded({
        supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: tip },
        txs: history(tx(paidAt, DEC4.payout)), blocks: stacksBlocks(made),
      }).io);
      if (!reading.verified) { wrong.push(`${tip - stop} after the stop: not verified, ${reading.why}`); continue; }
      // Blocks that count since the payout: the three to the stop, and those since Stacks came back.
      const want = 2 + (tip >= back ? tip - back + 1 : 0) < N ? "YELLOW" : "RED";
      if (reading.signal !== want) wrong.push(`${tip - stop} after the stop: ${reading.signal}, want ${want}`);
      const said = por.auditFrom(reading, peg, null, null).recommendation;
      const stopped = tip - stop > 6 && want === "YELLOW";
      if (stopped && !/\(no Stacks block was reported for at least \d+ of them, and no withdrawal can finish without one\)/.test(said)) wrong.push(`${tip - stop} after the stop: "${said}"`);
      if (stopped && !said.includes("Once Stacks has kept up with 24 Bitcoin blocks after those payouts they no longer count")) wrong.push(`${tip - stop} after the stop: "${said}"`);
    }
    expect(wrong).toEqual([]);
  });
});

/** "Every source answered" over a reserve that reads RED would look like good news. */
describe("doctor says what the reserve reads, not only that it could be read", () => {
  const ok = [{ name: "a source", ok: true, detail: "fine" }];
  const at = async (ratio: number) => por.readReserve(recorded({ address: (a) => addressBody(satsFor(ratio), a) }).io);
  test("GREEN is ok, YELLOW a warning, RED critical, no reading degraded, each with its signal and its words", async () => {
    const green = por.doctorReport(ok, await at(1));
    expect([green.status, green.hodlmm_signal]).toEqual(["ok", "GREEN"]);
    expect(green.message).toContain("The sBTC reserve reads GREEN: fully backed.");
    const yellow = por.doctorReport(ok, await at(0.997));
    expect([yellow.status, yellow.hodlmm_signal]).toEqual(["warning", "YELLOW"]);
    expect(yellow.message).toContain("The sBTC reserve reads YELLOW: ");
    const red = por.doctorReport(ok, await at(0.9));
    expect([red.status, red.hodlmm_signal]).toEqual(["critical", "RED"]);
    expect(red.message).toContain("The sBTC reserve reads RED: BTC reserve covers only 90.00% of circulating sBTC");
    const none = por.doctorReport([{ ...ok[0], ok: false }], await at(0.2));
    expect([none.status, none.hodlmm_signal]).toEqual(["degraded", "DATA_UNAVAILABLE"]);
    expect(none.message).not.toMatch(/The sBTC reserve reads/);
    // A source down does not hide a RED that was read.
    const both = por.doctorReport([{ ...ok[0], ok: false }], await at(0.9));
    expect(both.hodlmm_signal).toBe("RED");
    expect(both.message).toContain("reads RED");
  });
});

describe("the sBTC price and its peg: only from prices that pass the two-source rule", () => {
  const sbtcBitflow = (price: number | null) => ({
    ...FEEDS.bitflow,
    data: FEEDS.bitflow.data.map((pool: any) => ({
      ...pool,
      tokens: Object.fromEntries(Object.entries(pool.tokens).map(([side, t]: [string, any]) =>
        [side, t.contract === por.PRICE_SOURCES.sbtc.bitflow ? (price === null ? { ...t, contract: "SP000000000000000000002Q6VF78.none" } : { ...t, priceUsd: price }) : t])),
    })),
  });
  const btc = FEEDS.coingecko.bitcoin.usd;
  const states: [string, Answer, Answer, number, boolean][] = [
    ["both live and agreeing", { body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S, true],
    ["Bitflow 2.5% under Bitcoin", { body: sbtcBitflow(btc * 0.975) }, { body: FEEDS.coingecko }, NOW_S, true],
    ["Bitflow 3.5% under Bitcoin", { body: sbtcBitflow(btc * 0.965) }, { body: FEEDS.coingecko }, NOW_S, false],
    ["sBTC missing from Bitflow", { body: sbtcBitflow(null) }, { body: FEEDS.coingecko }, NOW_S, false],
    ["CoinGecko stale", { body: FEEDS.bitflow }, { body: FEEDS.coingecko }, FEEDS.coingecko.bitcoin.last_updated_at + 200, false],
    ["CoinGecko ahead of this clock", { body: FEEDS.bitflow }, { body: FEEDS.coingecko }, FEEDS.coingecko.bitcoin.last_updated_at - 20, false],
    ["CoinGecko throttled", { body: FEEDS.bitflow }, { failed: "throttled, HTTP 429" }, NOW_S, false],
    ["Bitflow down", { failed: "HTTP 503" }, { body: FEEDS.coingecko }, NOW_S, false],
    ["CoinGecko without Bitcoin", { body: FEEDS.bitflow }, { body: { blockstack: FEEDS.coingecko.blockstack } }, NOW_S, false],
  ];

  test("today: Bitflow's sBTC at $48,547 against CoinGecko's Bitcoin at $48,539 is a 0.02% gap, measured", () => {
    const peg = por.pegReading({ body: FEEDS.bitflow }, { body: FEEDS.coingecko }, NOW_S);
    expect(peg.why).toBeNull();
    expect(peg.btc_usd).toBe(48539);
    expect(peg.sbtc_usd).toBe(48547);
    expect(peg.deviation_pct).toBeCloseTo((48547 - 48539) / 48539 * 100, 10);
  });

  test("the class: a peg figure exists only when the two sources agree and are live; with none, no peg issue, no figure, and the reason is said", async () => {
    const reading = await por.readReserve(recorded().io);
    const wrong: string[] = [];
    for (const [name, bitflow, coingecko, now, measured] of states) for (const fees of [null, { fastestFee: 3, congestion: "low" as const }, { fastestFee: 90, congestion: "high" as const }]) {
      const peg = por.pegReading(bitflow, coingecko, now);
      const audit = por.auditFrom(reading, peg, fees, null);
      const tag = `${name}, fees ${fees?.congestion ?? "unread"}`;
      if ((peg.why === null) !== measured) wrong.push(`${tag}: measured ${peg.why === null}, want ${measured}`);
      const b = audit.breakdown;
      if (!b) { wrong.push(`${tag}: no breakdown on a verified reading`); continue; }
      if (measured) {
        if (b.price_deviation_pct === null || b.sbtc_price_usd === null || b.btc_price_usd === null) wrong.push(`${tag}: a measured peg left out`);
      } else {
        if (b.price_deviation_pct !== null || b.sbtc_price_usd !== null || b.btc_price_usd !== null) wrong.push(`${tag}: a figure from prices that did not agree`);
        if (/peg deviation/i.test(audit.recommendation)) wrong.push(`${tag}: a peg issue with no peg figure`);
        if (!audit.recommendation.includes("No peg figure this run")) wrong.push(`${tag}: the missing peg is not said`);
      }
      if (audit.status === "critical" || /exit hodlmm/i.test(audit.recommendation) || audit.hodlmm_signal !== "GREEN") {
        wrong.push(`${tag}: ${audit.hodlmm_signal}, ${audit.status}, "${audit.recommendation}" on a fully backed reserve`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("a reserve just under full backing, with a notable peg gap and high fees, is a warning, never advice to exit", async () => {
    const peg = por.pegReading({ body: sbtcBitflow(btc * 0.975) }, { body: FEEDS.coingecko }, NOW_S);
    const reading = await por.readReserve(recorded({ address: (a) => addressBody(satsFor(0.997), a) }).io);
    const audit = por.auditFrom(reading, peg, { fastestFee: 90, congestion: "high" }, null);
    expect(audit.hodlmm_signal).toBe("YELLOW");
    expect(audit.status).toBe("warning");
    expect(audit.recommendation).not.toMatch(/exit hodlmm/i);
  });

  test("a 2.5% gap is said as a notable peg deviation, and the signal stays GREEN", async () => {
    const peg = por.pegReading({ body: sbtcBitflow(btc * 0.975) }, { body: FEEDS.coingecko }, NOW_S);
    const audit = por.auditFrom(await por.readReserve(recorded().io), peg, null, null);
    expect(audit.recommendation).toContain("notable peg deviation 2.50%");
    expect(audit.hodlmm_signal).toBe("GREEN");
    expect(audit.status).toBe("warning");
  });
});

describe("one reserve rule and one price rule in every skill that reads them", () => {
  const src = async (path: string) => Bun.file(new URL(path, import.meta.url).pathname).text();
  const block = (text: string, start: string, end: string) => {
    const from = text.indexOf(start);
    const to = text.indexOf(end);
    if (from < 0 || to < from) throw new Error(`block ${start} not found`);
    return text.slice(from, to + end.length);
  };

  test("the shared reserve block is word for word the same in the reserve check, the engine and the arbiter", async () => {
    const start = "// ── sBTC reserve: the signers' Bitcoin address";
    const end = "// End of the shared sBTC reserve block.";
    const mine = block(await src("../sbtc-proof-of-reserve.ts"), start, end);
    expect(block(await src("../../stacks-alpha-engine/stacks-alpha-engine.ts"), start, end)).toBe(mine);
    expect(block(await src("../../hodlmm-rebalance-arbiter/hodlmm-rebalance-arbiter.ts"), start, end)).toBe(mine);
  });

  test("the shared dollar price block is word for word the same as the scout's and the engine's", async () => {
    const start = "// ── Dollar prices: two live sources that agree";
    const end = "// End of the shared dollar price block.";
    const mine = block(await src("../sbtc-proof-of-reserve.ts"), start, end);
    expect(block(await src("../../zbg-yield-scout/zbg-yield-scout.ts"), start, end)).toBe(mine);
    expect(block(await src("../../stacks-alpha-engine/stacks-alpha-engine.ts"), start, end)).toBe(mine);
  });
});
