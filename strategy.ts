// strategy.ts — pure strategy core (no I/O, fully unit-testable).
//
// Race: predicted-predictions-week-01, ranked by annualized MPPM(gamma=10)
// over UTC calendar-day splits, paid places need MPPM > 0, >=10 window
// fills, >=80% of accepted orders tagged mf1.<commit8>.<n>, prediction
// contracts only. Deadline 2027-01-02T23:47Z.
//
// Design (gamma=10 punishes variance ~ mu - 5*sigma^2 per day):
//   * NO resolution coin-flips: only contracts expiring >=48h AFTER the
//     deadline, so no binary settle jump lands inside the window. PnL is
//     mark-to-market drift only, exited before the deadline.
//   * Mid-price band only (0.35-0.65): symmetric payoff, no 0.90-favorite
//     skew (win $0.10 / lose $0.90 is exactly what gamma=10 hates) and
//     no 0.05 longshots.
//   * Dip-buy rule: the side's public price fell >=2.5c in 24h while
//     staying in band (short-horizon mean reversion in liquid event
//     markets). Honest: this is a variance-bounded bet, not a proven
//     edge — sizing/exits do the MPPM work.
//   * Diversified: max 1 position per event (event_id / neg-risk group),
//     <=8 contracts, $750 max per contract, gross cap 6% of equity.
//   * Exits: +8c take-profit, -8c stop, or flatten in the last 6h.
//   * Low frequency: one decision cycle per 6h, <=2 new entries/cycle.
//   * Fills pacing: target 16 fills; if pace lags, the dip threshold
//     relaxes and a price-capped 0.50 limit basket on distinct events
//     guarantees attempts (limit price caps the worst entry at 0.50).
import { createHash } from "node:crypto";
import type { Instrument } from "./predicted.ts";

export interface Cfg {
  bandLo: number; bandHi: number;      // entry price band
  dipMin: number;                      // min 24h drop (price points) to enter
  maxPositions: number;
  maxPerContractUsd: number;
  maxGrossFrac: number;                // of equity
  takeProfit: number; stopLoss: number; // price points from entry
  minDaysAfterDeadline: number;        // expiry must be >= deadline + this
  maxDaysAfterDeadline: number;
  minFills: number;                    // pacing target (bounty floor is 10)
  cycleHours: number;
  maxNewPerCycle: number;
}

export const DEFAULT_CFG: Cfg = {
  bandLo: 0.35, bandHi: 0.65,
  dipMin: 0.025,
  maxPositions: 8,
  maxPerContractUsd: 750,
  maxGrossFrac: 0.06,
  takeProfit: 0.08, stopLoss: 0.08,
  minDaysAfterDeadline: 2,
  maxDaysAfterDeadline: 60,
  minFills: 16,
  cycleHours: 6,
  maxNewPerCycle: 2,
};

export interface Quote {
  price: number;          // public mid/last for this outcome side, (0,1)
  change24h: number;      // price points, signed
  liquidityUsd: number;
  matchedName: string;    // public market question we matched
  matchScore: number;     // 0..1 token overlap
}

export interface Candidate {
  inst: Instrument;
  quote: Quote;
  eventKey: string;
}

/** Event identity for diversification: event_id, else neg-risk group, else symbol stem. */
export function eventKey(inst: Instrument): string {
  if (inst.event_id) return `ev:${inst.event_id}`;
  if (inst.neg_risk_group_id) return `nr:${inst.neg_risk_group_id}`;
  return `sym:${inst.symbol.replace(/-[^-]*$/, "")}`;
}

/**
 * Hard eligibility gates. Anything failing one is never ordered:
 * prediction class, tradable, active, not close-only, resolution open
 * (when reported), expiry safely after the deadline.
 */
export function eligible(inst: Instrument, deadlineMs: number, cfg: Cfg = DEFAULT_CFG): boolean {
  if (inst.asset_class !== "prediction") return false;
  if (!inst.tradable || inst.status !== "active" || inst.close_only) return false;
  if (inst.resolution_status !== undefined && inst.resolution_status !== "open") return false;
  if (!inst.expiration) return false;
  const expMs: number = Date.parse(`${inst.expiration}T00:00:00Z`);
  if (!Number.isFinite(expMs)) return false;
  const daysAfter: number = (expMs - deadlineMs) / 86400000;
  return daysAfter >= cfg.minDaysAfterDeadline && daysAfter <= cfg.maxDaysAfterDeadline;
}

/** Entry signal on a quoted candidate. dipThreshold relaxes under pacing pressure. */
export function entrySignal(q: Quote, dipThreshold: number, cfg: Cfg = DEFAULT_CFG): boolean {
  return q.matchScore >= 0.6
    && q.price >= cfg.bandLo && q.price <= cfg.bandHi
    && q.change24h <= -dipThreshold
    && q.liquidityUsd >= 20000;
}

/**
 * Pick new entries: signal first, best dip first, one per event, not
 * already held, respecting position/gross caps. Pure.
 */
export function pickEntries(
  candidates: Candidate[],
  heldEventKeys: Set<string>,
  heldCount: number,
  heldGrossUsd: number,
  equityUsd: number,
  dipThreshold: number,
  cfg: Cfg = DEFAULT_CFG,
): Candidate[] {
  const sorted: Candidate[] = candidates
    .filter((c) => entrySignal(c.quote, dipThreshold, cfg) && !heldEventKeys.has(c.eventKey))
    .sort((a, b) => a.quote.change24h - b.quote.change24h);
  const out: Candidate[] = [];
  const usedEvents: Set<string> = new Set(heldEventKeys);
  let gross: number = heldGrossUsd;
  for (const c of sorted) {
    if (out.length >= cfg.maxNewPerCycle) break;
    if (heldCount + out.length >= cfg.maxPositions) break;
    if (usedEvents.has(c.eventKey)) continue;
    if (gross + cfg.maxPerContractUsd > cfg.maxGrossFrac * equityUsd) break;
    out.push(c); usedEvents.add(c.eventKey); gross += cfg.maxPerContractUsd;
  }
  return out;
}

/** Contracts to buy: budget / price, floored to qty_increment, >= min_qty or 0. */
export function sizeQty(inst: Instrument, price: number, budgetUsd: number): number {
  const inc: number = Number(inst.qty_increment) || 1;
  const minQty: number = Number(inst.min_qty) || inc;
  const mult: number = Number(inst.multiplier) || 1;
  if (!(price > 0) || !(budgetUsd > 0)) return 0;
  const raw: number = budgetUsd / (price * mult);
  const qty: number = Math.floor(raw / inc + 1e-9) * inc;
  return qty >= minQty ? Number(qty.toFixed(8)) : 0;
}

export type ExitReason = "take-profit" | "stop-loss" | "deadline-flatten" | "hold";
export function exitDecision(entryPrice: number, price: number, hoursLeft: number, cfg: Cfg = DEFAULT_CFG): ExitReason {
  if (hoursLeft <= 6) return "deadline-flatten";
  if (price - entryPrice >= cfg.takeProfit) return "take-profit";
  if (entryPrice - price >= cfg.stopLoss) return "stop-loss";
  return "hold";
}

/**
 * Fills pacing. Expected fills by now = minFills * elapsed fraction.
 * Returns the dip threshold to use this cycle and whether the capped
 * 0.50-limit fallback basket may fire (only when badly behind and no
 * signal entries were found — decided by the runner).
 */
export function pacing(fillsSoFar: number, elapsedFrac: number, cfg: Cfg = DEFAULT_CFG):
  { dipThreshold: number; behindBy: number; fallbackAllowed: boolean } {
  const expected: number = cfg.minFills * Math.min(1, Math.max(0, elapsedFrac));
  const behindBy: number = expected - fillsSoFar;
  if (behindBy <= 1) return { dipThreshold: cfg.dipMin, behindBy, fallbackAllowed: false };
  if (behindBy <= 3) return { dipThreshold: cfg.dipMin / 2, behindBy, fallbackAllowed: false };
  return { dipThreshold: 0, behindBy, fallbackAllowed: true };
}

/** Annualized MPPM(gamma) over daily returns, 365 periods/year (bounty spec). */
export function mppm(dailyReturns: number[], gamma: number = 10): number {
  if (dailyReturns.length === 0) return NaN;
  const mean: number = dailyReturns.reduce((s, r) => s + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (365 / (1 - gamma)) * Math.log(mean);
}

// ---------- order tagging & bind nonce ----------
export function raceTag(commit8: string, n: number): string {
  if (!/^[0-9a-f]{8}$/i.test(commit8)) throw new Error(`commit8 must be 8 hex chars, got "${commit8}"`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`tag counter n must be a positive integer, got ${n}`);
  return `mf1.${commit8.toLowerCase()}.${n}`;
}

const B32: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; // RFC 4648, no padding
export function base32(bytes: Buffer): string {
  let bits: number = 0; let val: number = 0; let out: string = "";
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

/**
 * Deterministic bind nonce (make.fun entry_link check):
 *   mf1:<40-char lowercase unpadded RFC4648 base32 of
 *        sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")>
 * 40 base32 chars = first 25 digest bytes. WARNING: makefunAccountId's
 * exact source/format is not in public docs — re-verify against the
 * bounty kit bind helper before placing the real bind order.
 */
export function bindNonce(slug: string, makefunAccountId: string, agentId: string): string {
  if (!slug || !makefunAccountId || !agentId) {
    throw new Error("bindNonce requires slug, makefunAccountId (MAKEFUN_ACCOUNT_ID) and agentId (PREDICTED_AGENT_ID)");
  }
  const digest: Buffer = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`)
    .digest();
  return `mf1:${base32(digest.subarray(0, 25)).toLowerCase()}`;
}

/**
 * Far-below-touch resting bind order. BTC-USD limit $1 can never fill,
 * so it creates no out-of-class fill on this prediction-only agent.
 * This object is PREDICTED.json's `order` verbatim — never edit after
 * placing (receipt.body_hash is sha256 of its canonical JSON).
 */
export function bindOrderSpec(slug: string, makefunAccountId: string, agentId: string): Record<string, string> {
  return {
    client_order_id: bindNonce(slug, makefunAccountId, agentId),
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: "0.0001",
    limit_price: "1",
  };
}
