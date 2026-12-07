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

const REC = await Bun.file(new URL("./fixtures/reserve-2026-12-07.json", import.meta.url).pathname).json();
const FEEDS = await Bun.file(new URL("../../zbg-yield-scout/tests/fixtures/price-feeds-2026-12-07.json", import.meta.url).pathname).json();
const LIVE = "bc1psptt20t7g8u0sz629k4y27c8lqd3kh6zqds4937s2hxecl7d7afsrhteyx";
const SWEPT = "bc1pkwxwvhvtu5vc2rvw0emetlwf6z0jxj32geng57dsa8jgl47p84lspwnc8x";
const SUPPLY = 1131.93859713;
const NOW_S = FEEDS.coingecko.bitcoin.last_updated_at + 30;

type Answer = { body: unknown } | { failed: string };

/** The Bitcoin tip these tests read at, unless a test names another. */
const TIP = 979170;

/**
 * Reads served from recorded answers, every one written down so a test can say what was and was not asked. The
 * address's history is empty unless a test gives one: no payout in the window.
 */
function recorded(over: {
  signers?: Answer; supply?: Answer; address?: (a: string) => Answer; tip?: Answer; txs?: (a: string, after: string | null) => Answer;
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
      return over.txs ? over.txs(address, after) : { body: [] };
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
/** A history of one page: these transactions first, then nothing older. */
const history = (...txs: unknown[]) => (_a: string, after: string | null): Answer => ({ body: after === null ? txs : [] });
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
const addressBody = (sats: number, address = LIVE) => ({
  body: { address, chain_stats: { funded_txo_count: 2, funded_txo_sum: sats + 1000, spent_txo_count: 1, spent_txo_sum: 1000, tx_count: 2 } },
});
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
    expect(audit.recommendation).toContain("covers only 95.89% of circulating sBTC");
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
    expect(asked.some((a) => a === "tip" || a.startsWith("history"))).toBe(false);
    const short = recorded({ address: (a) => addressBody(satsFor(0.998), a), txs: history(tx(TIP, satsFor(0.5))) });
    const reading = await por.readReserve(short.io);
    expect(reading.verified && reading.signal).toBe("YELLOW");
  });

  test("the class: any answer from the new reads that does not check is 'could not verify', never GREEN, never RED, never an exit", async () => {
    const page = (...txs: unknown[]) => history(...txs);
    const broken = (f: (t: ReturnType<typeof tx>) => unknown) => page(f(tx(DEC4.height, DEC4.payout)));
    const outOfOrder = Array.from({ length: 25 }, () => tx(DEC4.tip - 1, 0));
    const cases: [string, { tip?: Answer; txs?: (a: string, after: string | null) => Answer }][] = [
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
      ["more history in the window than four pages hold", { txs: (_a, after) => ({ body: Array.from({ length: 25 }, (_, i) => ({ ...tx(DEC4.tip, 0), txid: `${after ?? ""}${i}`.padStart(64, "0").slice(-64) })) }) }],
    ];
    const wrong: string[] = [];
    for (const [name, over] of cases) {
      const reading = await por.readReserve(recorded({ supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip }, ...over }).io);
      const audit = por.auditFrom(reading, peg, null, null);
      if (reading.verified) { wrong.push(`${name}: verified ${reading.signal}`); continue; }
      if (!/^mempool\.space|more transactions in the last/.test(reading.why)) wrong.push(`${name}: the reason "${reading.why}"`);
      if (audit.hodlmm_signal !== "DATA_UNAVAILABLE" || /exit hodlmm|\bRED\b/i.test(audit.recommendation)) wrong.push(`${name}: ${audit.hodlmm_signal} "${audit.recommendation}"`);
    }
    expect(wrong).toEqual([]);
  });

  test("a tip or history read that throws is a read that failed: 'could not verify', with the error, never a crash", async () => {
    for (const which of ["tipHeight", "addressTxs"] as const) {
      const { io } = recorded({ supply: supplyOf(DEC4.supply), address: (a) => addressBody(DEC4.balance, a), tip: { body: DEC4.tip }, txs: history(tx(DEC4.height, DEC4.payout)) });
      io[which] = async () => { throw new Error("socket hang up"); };
      const reading = await por.readReserve(io);
      expect(reading.verified).toBe(false);
      if (!reading.verified) expect(reading.why).toMatch(/^mempool\.space did not give .*\(socket hang up\)$/);
    }
  });

  test("the live reads, below full backing, ask mempool.space's tip and the address's history, and nothing else new", async () => {
    const urls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      urls.push(url.replace(/^https:\/\/[^/]+/, ""));
      if (url.endsWith("/sbtc-registry/get-current-signer-data")) return Response.json(REC.signer_data);
      if (url.endsWith("/sbtc-token/get-total-supply")) return Response.json({ okay: true, result: "0x0701" + DEC4.supply.toString(16).padStart(32, "0") });
      if (url.endsWith(`/address/${LIVE}`)) return Response.json(addressBody(DEC4.balance).body);
      if (url.endsWith("/blocks/tip/height")) return new Response(String(DEC4.tip));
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
      "/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-registry/get-current-signer-data",
      "/v2/contracts/call-read/SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4/sbtc-token/get-total-supply",
    ]);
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
