import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { vetToken } from "./vet.js";
import { fetchReport, type RugcheckReport } from "./rugcheck.js";
import { fetchTokenFacts } from "./onchain.js";
import { holdersExcludingAmms } from "./holders.js";
import { detectInsiderClusterPct } from "./clusters.js";
import { installConfig, restoreConfig } from "../test/config.js";
import { useMemoryDb, resetTestDb } from "../test/db.js";
import { getDb, isBlacklisted, now, recordCreatorRug } from "../db/db.js";

// Fail-closed vetting behavior (audit #8/#9): the engine must hard-fail when it
// is blind, and the creator one-strike system must actually block re-offenders.

vi.mock("./onchain.js", () => ({ fetchTokenFacts: vi.fn() }));
vi.mock("./rugcheck.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rugcheck.js")>()),
  fetchReport: vi.fn(),
}));
vi.mock("./holders.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./holders.js")>()),
  holdersExcludingAmms: vi.fn(async () => []),
}));
vi.mock("./clusters.js", () => ({ detectInsiderClusterPct: vi.fn(async () => null) }));
vi.mock("./jupdata.js", () => ({ jupAsset: vi.fn(async () => null) }));
vi.mock("../scanner/gmgn.js", () => ({
  tokenSecurity: vi.fn(async () => null),
  tokenTraderTags: vi.fn(async () => null),
}));

const MINT = "Tok1111111111111111111111111111111111111";
const CREATOR = "Cr1111111111111111111111111111111111111";
const THREE_H_AGO = Date.now() - 3 * 3600_000;

const factsMock = vi.mocked(fetchTokenFacts);
const reportMock = vi.mocked(fetchReport);
const sharesMock = vi.mocked(holdersExcludingAmms);
const scanMock = vi.mocked(detectInsiderClusterPct);

/** One RugCheck network holding `pct`% of the 1e9 supply. */
const network = (pct: number) => [{ id: "n1", type: "transfer" as const, size: 3, tokenAmount: pct * 1e7, currentHolding: pct * 1e7 }];

function onchainFacts() {
  return {
    mintAuthority: null,
    freezeAuthority: null,
    tokenProgram: "spl-token",
    token2022Extensions: [],
    supplyRaw: 1_000_000_000,
    decimals: 6,
    largestAccounts: [],
  };
}

function rugReport(partial: Partial<RugcheckReport> = {}): RugcheckReport {
  return {
    score: 0,
    score_normalised: 10,
    risks: [],
    creator: CREATOR,
    creatorTokens: null,
    rugged: false,
    graphInsidersDetected: 0,
    insiderNetworks: network(1),
    totalHolders: 500,
    totalLPProviders: 10,
    totalMarketLiquidity: 1e6,
    launchpad: null,
    topHolders: [
      { address: "H1", owner: "H1", pct: 5, insider: false },
      { address: "H2", owner: "H2", pct: 4, insider: false },
    ],
    markets: null,
    detectedAt: new Date(THREE_H_AGO).toISOString(),
    ...partial,
  };
}

function gatesOf(r: Awaited<ReturnType<typeof vetToken>>): string[] {
  return r.hardFailures.map((f) => f.gate);
}

describe("vetToken fail-closed gates", () => {
  beforeEach(() => {
    useMemoryDb();
    installConfig();
    factsMock.mockReset().mockResolvedValue(onchainFacts());
    reportMock.mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    restoreConfig();
    resetTestDb();
  });

  it("hard-fails holder_data_unavailable when RugCheck AND RPC holder data are blind", async () => {
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(r.verdict).toBe("fail");
    expect(gatesOf(r)).toContain("holder_data_unavailable");
    // Transient blindness must not burn the token's 24h blacklist slot.
    expect(isBlacklisted(MINT)).toBeNull();
  });

  it("does not fire holder_data_unavailable when RugCheck holders exist", async () => {
    reportMock.mockResolvedValue(rugReport());
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(gatesOf(r)).not.toContain("holder_data_unavailable");
    expect(r.verdict).toBe("pass");
  });

  it("H1/H6: a labeled pool is not the largest holder, and a whale behind it still fails", async () => {
    const owner = PublicKey.findProgramAddressSync([Buffer.from("pool")], SystemProgram.programId)[0].toBase58();
    const pool = { address: "PoolTa", owner, pct: 60, insider: false };
    const knownAccounts = { [owner]: { name: "Pump Fun AMM", type: "AMM" } };
    reportMock.mockResolvedValue(rugReport({ knownAccounts, topHolders: [pool, { address: "H1", owner: "H1", pct: 5, insider: false }] }));
    const ok = await vetToken(MINT, THREE_H_AGO);
    expect(ok.verdict).toBe("pass");
    expect(ok.facts.singleHolderPct).toBe(5);
    expect(ok.facts.top10Pct).toBe(5);

    reportMock.mockResolvedValue(rugReport({ knownAccounts, topHolders: [pool, { address: "W", owner: "W", pct: 20, insider: false }] }));
    const whale = await vetToken("Tok2222222222222222222222222222222222222", THREE_H_AGO);
    expect(gatesOf(whale)).toContain("single_holder");
    expect(whale.facts.singleHolderPct).toBe(20);
  });

  it("respects the holder_gate_enabled master switch", async () => {
    installConfig((c) => { c.vetting.holder_gate_enabled = false; });
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(gatesOf(r)).not.toContain("holder_data_unavailable");
  });

  it("hard-fails age_unknown when both age sources are missing", async () => {
    reportMock.mockResolvedValue(rugReport({ detectedAt: null }));
    const r = await vetToken(MINT, null);
    expect(gatesOf(r)).toContain("age_unknown");
  });

  // A revived old meme is a valid pool: the pool gates already proved it has
  // live fee flow and volume, and mint age carries no score/sizing weight.
  it("admits a mature mint by default — no upper age ceiling", async () => {
    const NINETY_DAYS_AGO = Date.now() - 90 * 24 * 3600 * 1000;
    reportMock.mockResolvedValue(rugReport({ detectedAt: new Date(NINETY_DAYS_AGO).toISOString() }));
    const r = await vetToken(MINT, null);
    expect(gatesOf(r)).not.toContain("age_max");
    expect(r.verdict).toBe("pass");
    // The age is still measured and recorded — we dropped the gate, not the fact.
    expect(r.facts.tokenAgeMinutes).toBeGreaterThan(89 * 1440);
  });

  it("still caps mint age when the operator re-enables age_max", async () => {
    const NINETY_DAYS_AGO = Date.now() - 90 * 24 * 3600 * 1000;
    reportMock.mockResolvedValue(rugReport({ detectedAt: new Date(NINETY_DAYS_AGO).toISOString() }));
    installConfig((c) => { c.vetting.age_max_enabled = true; c.vetting.age_max_days = 14; });
    const r = await vetToken(MINT, null);
    expect(gatesOf(r)).toContain("age_max");
    expect(r.verdict).toBe("fail");
  });

  // age_min is the SAFETY gate — dropping the ceiling must not touch the floor.
  it("still rejects a mint inside the instant-rug window", async () => {
    reportMock.mockResolvedValue(rugReport({ detectedAt: new Date(Date.now() - 5 * 60_000).toISOString() }));
    const r = await vetToken(MINT, null);
    expect(gatesOf(r)).toContain("age_min");
    expect(r.verdict).toBe("fail");
  });

  it("skips age_unknown only when BOTH age gates are disabled", async () => {
    reportMock.mockResolvedValue(rugReport({ detectedAt: null }));
    // Sets BOTH preconditions explicitly: age_max ships disabled, so relying on
    // the default here would assert nothing once age_min is switched off.
    installConfig((c) => {
      c.vetting.age_min_enabled = false;
      c.vetting.age_max_enabled = true;
    });
    expect(gatesOf(await vetToken(MINT, null))).toContain("age_unknown");
    installConfig((c) => {
      c.vetting.age_min_enabled = false;
      c.vetting.age_max_enabled = false;
    });
    expect(gatesOf(await vetToken(MINT, null))).not.toContain("age_unknown");
  });

  it("one strike: recordCreatorRug blocks the creator's next mint", async () => {
    recordCreatorRug(CREATOR); // what loop.ts calls on P0
    reportMock.mockResolvedValue(rugReport()); // fresh token, same creator
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(r.verdict).toBe("fail");
    expect(gatesOf(r)).toContain("creator_blacklist");
    expect(gatesOf(r)).toContain("creator_rug_history");
    expect(r.facts.creatorRugCount).toBe(1);
  });

  it("creator strikes apply from the local DB even when RugCheck is down", async () => {
    getDb().prepare(
      "INSERT INTO tokens (mint, creator, first_seen) VALUES (?, ?, ?)"
    ).run(MINT, CREATOR, now());
    recordCreatorRug(CREATOR);
    const r = await vetToken(MINT, THREE_H_AGO); // report = null
    expect(gatesOf(r)).toContain("creator_blacklist");
    expect(gatesOf(r)).toContain("creator_rug_history");
  });

  it("records security_data_unavailable when the honeypot source is blind", async () => {
    reportMock.mockResolvedValue(rugReport());
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(r.facts.securityDataUnavailable).toBe(true);
    // Soft note only — must not hard-fail an otherwise clean token.
    expect(r.verdict).toBe("pass");
  });
});

// Written before the gate. On 2026-12-13 TWO was bought while RugCheck was down
// and the RPC scan was blind; nine minutes later RugCheck read 35.6% against a
// 10% limit. Ways "no insider reading" can go wrong:
//  U1 both sources blind and the token passes
//  U2 RugCheck answers but lists no networks, the scan is blind, and it passes
//  U3 networks exist but supply is unknown, so no % can be computed, and it passes
//  U4 a measured 0% is mistaken for "no reading" and a clean token is refused
//  U5 blindness burns the token's 24h blacklist slot, so recovery comes too late
//  U6 blindness masks a permanent failure, which then escapes the blacklist
//  U7 a token over the limit is reported as unreadable instead
//  U8 the gate fires with the operator's insider switch off
describe("insider gate with no reading", () => {
  beforeEach(() => {
    useMemoryDb();
    installConfig();
    factsMock.mockReset().mockResolvedValue({ ...onchainFacts(), largestAccounts: [{ address: "a", amount: 1 }] as never });
    reportMock.mockReset().mockResolvedValue(null);
    // RPC holders resolve, as they did for TWO: only the insider reading is missing.
    sharesMock.mockReset().mockResolvedValue([{ owner: "H1", pct: 5 }, { owner: "H2", pct: 4 }] as never);
    scanMock.mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    restoreConfig();
    resetTestDb();
  });

  it("U1/U5: RugCheck down and the scan blind fails, without a 24h ban", async () => {
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(r.verdict).toBe("fail");
    expect(gatesOf(r)).toEqual(["insider_data_unavailable"]);
    expect(isBlacklisted(MINT)).toBeNull();
    // Recovered on the next sweep: the same token passes.
    reportMock.mockResolvedValue(rugReport());
    expect((await vetToken(MINT, THREE_H_AGO)).verdict).toBe("pass");
  });

  it.each([["null", null], ["an empty list", []]])("U2: RugCheck lists no networks (%s) and the scan is blind", async (_n, insiderNetworks) => {
    reportMock.mockResolvedValue(rugReport({ insiderNetworks }));
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(gatesOf(r)).toEqual(["insider_data_unavailable"]);
    expect(isBlacklisted(MINT)).toBeNull();
  });

  it("U3: networks exist but supply is unknown", async () => {
    factsMock.mockResolvedValue({ ...onchainFacts(), supplyRaw: 0 });
    reportMock.mockResolvedValue(rugReport());
    expect(gatesOf(await vetToken(MINT, THREE_H_AGO))).toEqual(["insider_data_unavailable"]);
  });

  it.each([0, 6])("U4: a scan reading of %s%% is a reading", async (pct) => {
    scanMock.mockResolvedValue(pct);
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(r.verdict).toBe("pass");
    expect(r.facts.insiderClusterPct).toBe(pct);
  });

  it("U6: a permanent failure alongside blindness still earns the ban", async () => {
    sharesMock.mockResolvedValue([{ owner: "W", pct: 60 }] as never);
    const r = await vetToken(MINT, THREE_H_AGO);
    expect(gatesOf(r)).toContain("single_holder");
    expect(gatesOf(r)).toContain("insider_data_unavailable");
    expect(isBlacklisted(MINT)).toContain("single_holder");
  });

  it("U7: over the limit is insider_clusters, from either source", async () => {
    scanMock.mockResolvedValue(35.6);
    expect(gatesOf(await vetToken(MINT, THREE_H_AGO))).toEqual(["insider_clusters"]);
    reportMock.mockResolvedValue(rugReport({ insiderNetworks: network(35.6) }));
    expect(gatesOf(await vetToken("Tok2222222222222222222222222222222222222", THREE_H_AGO))).toEqual(["insider_clusters"]);
  });

  it("U8: respects the insider_gate_enabled master switch", async () => {
    installConfig((c) => { c.vetting.insider_gate_enabled = false; });
    expect((await vetToken(MINT, THREE_H_AGO)).verdict).toBe("pass");
  });
});
