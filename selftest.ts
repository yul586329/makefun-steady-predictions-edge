// selftest.ts — deterministic assertions + simulated race (no network).
// Run: node main.ts --selftest   (Node >=22.6 type-stripping; no dependencies)
import type { Instrument } from "./predicted.ts";
import { buildOrderPayload, predictedCfgFromEnv, roundToIncrement } from "./predicted.ts";
import { matchScore, quoteFor, type PolyMarket } from "./market.ts";
import {
  DEFAULT_CFG, base32, bindNonce, bindOrderSpec, eligible, entrySignal,
  eventKey, exitDecision, mppm, pacing, pickEntries, raceTag, sizeQty,
  type Candidate, type Quote,
} from "./strategy.ts";

let passed: number = 0;
function ok(cond: boolean, name: string): void {
  if (!cond) throw new Error(`FAIL: ${name}`);
  passed++; console.log(`  ok ${name}`);
}
function throws(fn: () => unknown, name: string): void {
  try { fn(); } catch { passed++; console.log(`  ok ${name}`); return; }
  throw new Error(`FAIL (expected throw): ${name}`);
}

const DEADLINE: number = Date.parse("2027-01-02T23:47:00Z");
function inst(over: Partial<Instrument> = {}): Instrument {
  return {
    symbol: "KXTEST-27JAN-H50", asset_class: "prediction", instrument_type: "binary",
    name: "Will the Fed cut rates in January", status: "active", tradable: true,
    event_id: "ev1", outcome_side: "yes", expiration: "2027-01-20",
    resolution_status: "open", multiplier: "1", price_increment: "0.01",
    qty_increment: "1", min_qty: "1", ...over,
  };
}
function quote(over: Partial<Quote> = {}): Quote {
  return { price: 0.5, change24h: -0.04, liquidityUsd: 100000, matchedName: "x", matchScore: 0.9, ...over };
}

// --- eligibility / purity gates ---
ok(eligible(inst(), DEADLINE), "eligible: prediction, tradable, expiry after deadline");
ok(!eligible(inst({ asset_class: "crypto" }), DEADLINE), "rejects non-prediction class (purity)");
ok(!eligible(inst({ tradable: false }), DEADLINE), "rejects non-tradable");
ok(!eligible(inst({ status: "halted" }), DEADLINE), "rejects halted");
ok(!eligible(inst({ close_only: true }), DEADLINE), "rejects close-only");
ok(!eligible(inst({ resolution_status: "disputed" }), DEADLINE), "rejects disputed resolution");
ok(!eligible(inst({ expiration: "2027-01-03" }), DEADLINE), "rejects expiry <48h after deadline (no settle jump)");
ok(!eligible(inst({ expiration: undefined }), DEADLINE), "rejects missing expiry");

// --- signal ---
ok(entrySignal(quote(), DEFAULT_CFG.dipMin), "signal: mid-band dip");
ok(!entrySignal(quote({ price: 0.9 }), DEFAULT_CFG.dipMin), "no 0.90 favorite (gamma=10 skew)");
ok(!entrySignal(quote({ price: 0.1 }), DEFAULT_CFG.dipMin), "no 0.10 longshot");
ok(!entrySignal(quote({ change24h: 0.03 }), DEFAULT_CFG.dipMin), "no chasing a rise");
ok(!entrySignal(quote({ matchScore: 0.4 }), DEFAULT_CFG.dipMin), "no weak name match");
ok(!entrySignal(quote({ liquidityUsd: 1000 }), DEFAULT_CFG.dipMin), "no illiquid market");

// --- diversification / caps ---
const cands: Candidate[] = [1, 2, 3].map((i) => {
  const it: Instrument = inst({ symbol: `KX${i}-27JAN-Y`, event_id: i === 3 ? "ev1" : `ev${i}` });
  return { inst: it, quote: quote({ change24h: -0.03 - i * 0.01 }), eventKey: eventKey(it) };
});
const picks: Candidate[] = pickEntries(cands, new Set(), 0, 0, 100000, DEFAULT_CFG.dipMin);
ok(picks.length === 2, "max 2 new entries per cycle");
ok(new Set(picks.map((p) => p.eventKey)).size === picks.length, "one position per event");
ok(pickEntries(cands, new Set(["ev:ev1", "ev:ev2", "ev:ev3"]), 3, 2250, 100000, 0).length === 0, "held events blocked");
ok(pickEntries(cands, new Set(), 8, 6000, 100000, 0).length === 0, "position cap blocks entries");

// --- sizing / increments ---
ok(sizeQty(inst(), 0.5, 750) === 1500, "sizeQty $750 @0.50 = 1500 contracts");
ok(sizeQty(inst({ qty_increment: "10", min_qty: "10" }), 0.51, 750) === 1470, "sizeQty floors to qty_increment");
ok(sizeQty(inst({ min_qty: "5000" }), 0.5, 750) === 0, "sizeQty below min_qty = 0 (skip)");
ok(roundToIncrement(0.517, 0.01) === 0.51, "limit price floored to price_increment");

// --- exits ---
ok(exitDecision(0.5, 0.59, 48) === "take-profit", "exit +8c take-profit");
ok(exitDecision(0.5, 0.41, 48) === "stop-loss", "exit -8c stop-loss");
ok(exitDecision(0.5, 0.52, 48) === "hold", "hold inside band");
ok(exitDecision(0.5, 0.52, 3) === "deadline-flatten", "flatten in last 6h");

// --- pacing ---
ok(pacing(8, 0.5).dipThreshold === DEFAULT_CFG.dipMin, "on pace: strict dip");
ok(pacing(5, 0.5).fallbackAllowed === false && pacing(5, 0.5).dipThreshold > 0, "slightly behind: relax dip");
ok(pacing(1, 0.5).fallbackAllowed === true, "badly behind: capped-limit fallback allowed");

// --- quote matching ---
const poly: PolyMarket[] = [{
  question: "Will the Fed cut rates in January?", outcomes: ["Yes", "No"],
  prices: [0.46, 0.54], change24h: -0.04, liquidityUsd: 500000, endMs: DEADLINE + 17 * 86400000,
}];
ok(matchScore("Will the Fed cut rates in January", poly[0].question) > 0.9, "name match score high");
const qYes: Quote | null = quoteFor(inst(), poly);
ok(qYes !== null && qYes.price === 0.46 && qYes.change24h === -0.04, "yes side quote + change");
const qNo: Quote | null = quoteFor(inst({ outcome_side: "no" }), poly);
ok(qNo !== null && qNo.price === 0.54 && qNo.change24h === 0.04, "no side mirrors price/change");
ok(quoteFor(inst({ name: "Will it rain in Oslo tomorrow" }), poly) === null, "unmatched instrument gets no quote");
ok(quoteFor(inst({ outcome_side: "maybe" }), poly) === null, "unknown outcome side gets no quote");

// --- order schema / tags / bind ---
const payload: Record<string, string> = buildOrderPayload({
  symbol: "KXTEST-27JAN-H50", assetClass: "prediction", side: "buy", type: "limit",
  qty: "1500", limitPrice: "0.51", clientOrderId: raceTag("abcd1234", 7),
  equityUsd: 100000, refPrice: 0.51,
});
ok(payload.asset_class === "prediction" && payload.client_order_id === "mf1.abcd1234.7"
  && payload.qty === "1500" && payload.limit_price === "0.51", "order payload fields + tag");
throws(() => buildOrderPayload({
  symbol: "X", assetClass: "prediction", side: "buy", type: "limit",
  qty: "1", notional: "10", limitPrice: "0.5", clientOrderId: "mf1.abcd1234.1",
}), "qty+notional xor enforced");
throws(() => buildOrderPayload({
  symbol: "X", assetClass: "prediction", side: "buy", type: "limit",
  qty: "100000", limitPrice: "0.5", clientOrderId: "mf1.abcd1234.1",
  equityUsd: 100000, refPrice: 0.5,
}), "25% size cap enforced");
ok(/^mf1:[a-z2-7]{40}$/.test(bindNonce("predicted-predictions-week-01", "acct", "agt_1")), "bind nonce mf1:<40 base32>");
ok(base32(Buffer.from([0xff])).length === 2, "base32 unpadded");
const bind: Record<string, string> = bindOrderSpec("predicted-predictions-week-01", "acct", "agt_1");
ok(bind.symbol === "BTC-USD" && bind.limit_price === "1" && bind.type === "limit",
  "bind order far-below-touch, never fills, no purity risk");
ok(predictedCfgFromEnv({}).dryRun === true, "dry-run is the default");

// --- MPPM reference ---
ok(Math.abs(mppm([0])) < 1e-12, "MPPM flat = 0");
ok(mppm([-0.02, 0, 0, 0, 0, 0, 0]) < -0.9, "MPPM: one -2% day ~ -1.0 (gamma=10)");
ok(mppm(new Array(7).fill(0.0008)) > 0.25, "MPPM: steady +0.08%/day > 0.25");

// --- simulated race: 6h cycles over the remaining window, seeded ---
// Synthetic binary mids random-walk in [0.2,0.8]; strategy rules run
// exactly as the runner applies them. Asserts >=12 fills and bounded
// gross/daily loss — the two hard gates this design must never break.
function rng(seed: number): () => number {
  let s: number = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t: number = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
interface SimPos { idx: number; qty: number; entry: number; ek: string }
function simulate(seed: number): { fills: number; ret: number; worstDay: number; maxGrossFrac: number } {
  const r: () => number = rng(seed);
  const N: number = 24;
  const prices: number[] = Array.from({ length: N }, () => 0.35 + r() * 0.3);
  const prevDay: number[] = [...prices];
  const cycles: number = 17; // ~4.25 days at 6h
  let equity: number = 100000; let fills: number = 0; let maxGrossFrac: number = 0;
  let positions: SimPos[] = [];
  const daily: number[] = []; let dayStart: number = equity;
  for (let c = 0; c < cycles; c++) {
    const hoursLeft: number = (cycles - c) * 6;
    // mark positions, realize exits
    const held: SimPos[] = [];
    for (const p of positions) {
      const reason = exitDecision(p.entry, prices[p.idx], hoursLeft);
      if (reason === "hold") held.push(p);
      else { equity += p.qty * (prices[p.idx] - p.entry); fills++; }
    }
    positions = held;
    if (hoursLeft > 6) {
      const pace = pacing(fills, c / cycles);
      const simCands: Candidate[] = prices.map((price, i) => {
        const it: Instrument = inst({ symbol: `KX${i}-27JAN-Y`, event_id: `ev${i}` });
        return { inst: it, quote: quote({ price, change24h: price - prevDay[i] }), eventKey: eventKey(it) };
      });
      const heldGross: number = positions.reduce((s, p) => s + p.qty * p.entry, 0);
      const chosen: Candidate[] = pickEntries(simCands, new Set(positions.map((p) => p.ek)),
        positions.length, heldGross, equity, pace.dipThreshold);
      const chosenIdx: Set<number> = new Set(chosen.map((x) => Number(x.inst.symbol.slice(2).split("-")[0])));
      if (chosen.length === 0 && pace.fallbackAllowed) {
        // capped 0.50 fallback: fills only if market at/below cap
        for (let i = 0; i < N && positions.length < DEFAULT_CFG.maxPositions; i++) {
          if (positions.some((p) => p.idx === i) || prices[i] > 0.5) continue;
          const qty: number = sizeQty(inst(), 0.5, DEFAULT_CFG.maxPerContractUsd / 2);
          positions.push({ idx: i, qty, entry: prices[i], ek: `ev:ev${i}` }); fills++;
          if (fills >= DEFAULT_CFG.minFills) break;
        }
      } else {
        for (const i of chosenIdx) {
          const px: number = Math.min(DEFAULT_CFG.bandHi, prices[i] + 0.01);
          const qty: number = sizeQty(inst(), px, DEFAULT_CFG.maxPerContractUsd);
          positions.push({ idx: i, qty, entry: px, ek: `ev:ev${i}` }); fills++;
        }
      }
    }
    const gross: number = positions.reduce((s, p) => s + p.qty * prices[p.idx], 0);
    maxGrossFrac = Math.max(maxGrossFrac, gross / equity);
    if (c % 4 === 3) { daily.push(equity / dayStart - 1); dayStart = equity; }
    for (let i = 0; i < N; i++) {
      prevDay[i] = prices[i];
      prices[i] = Math.min(0.8, Math.max(0.2, prices[i] + (r() - 0.5) * 0.06));
    }
  }
  for (const p of positions) { equity += p.qty * (prices[p.idx] - p.entry); fills++; }
  return { fills, ret: equity / 100000 - 1, worstDay: Math.min(...daily, 0), maxGrossFrac };
}
let minFills: number = Infinity; let worstDayAll: number = 0; let maxGrossAll: number = 0; let posPaths: number = 0;
for (let seed = 1; seed <= 200; seed++) {
  const s = simulate(seed);
  minFills = Math.min(minFills, s.fills);
  worstDayAll = Math.min(worstDayAll, s.worstDay);
  maxGrossAll = Math.max(maxGrossAll, s.maxGrossFrac);
  if (s.ret > 0) posPaths++;
}
console.log(`  sim 200 paths: minFills=${minFills} worstDay=${(worstDayAll * 100).toFixed(2)}% `
  + `maxGross=${(maxGrossAll * 100).toFixed(1)}% positivePaths=${posPaths}/200`);
ok(minFills >= 12, "simulated race always reaches >=12 fills (bounty floor 10)");
ok(maxGrossAll <= DEFAULT_CFG.maxGrossFrac + 0.01, "gross never exceeds cap (+mark drift)");
ok(worstDayAll > -0.01, "worst simulated day > -1% (gamma=10 tail bound)");

console.log(`selftest PASS (${passed} assertions)`);

// main.ts calls this after importing the module (assertions run on import).
export function runSelfTest(): void {}
