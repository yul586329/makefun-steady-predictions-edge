// market.ts — public quotes. predicted.gg serves no market data
// ("Bring your own quotes"), and its prediction feed provider is
// Polymarket (taxonomy feed_licences, intake_open). So quotes come
// from Polymarket's public Gamma API (no key) and are matched to
// predicted.gg instruments by name tokens + outcome side.
//
// Matching is deliberately strict: an instrument with no confident
// public quote is simply not traded on signal. Never guess a price
// for a binary contract — buying blind at 0.97 or 0.03 is how a
// gamma=10 score dies. (The only blind order this bot ever sends is
// the pacing fallback: a 0.50-capped limit, worst entry known.)
import type { Instrument } from "./predicted.ts";
import type { Quote } from "./strategy.ts";

export interface PolyMarket {
  question: string;
  outcomes: string[];
  prices: number[];
  change24h: number; // for outcomes[0]; the other side is its mirror
  liquidityUsd: number;
  endMs: number;
}

const GAMMA: string = "https://gamma-api.polymarket.com";

function parseJsonArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") { try { const j: unknown = JSON.parse(v); return Array.isArray(j) ? j : []; } catch { return []; } }
  return [];
}

/** Liquid active Polymarket markets, most 24h volume first. */
export async function fetchPolyMarkets(limit: number = 500): Promise<PolyMarket[]> {
  const url: string = `${GAMMA}/markets?active=true&closed=false&limit=${limit}&order=volume24hr&ascending=false`;
  const res: Response = await fetch(url, { headers: { "user-agent": "steady-predictions-bot/1.0" } });
  if (!res.ok) throw new Error(`polymarket gamma: HTTP ${res.status}`);
  const rows: unknown = await res.json();
  if (!Array.isArray(rows)) throw new Error("polymarket gamma: unexpected response");
  const out: PolyMarket[] = [];
  for (const r of rows as Record<string, unknown>[]) {
    const outcomes: string[] = parseJsonArray(r.outcomes).map(String);
    const prices: number[] = parseJsonArray(r.outcomePrices).map(Number);
    if (outcomes.length < 2 || prices.length !== outcomes.length) continue;
    if (prices.some((p) => !(p > 0 && p < 1))) continue;
    out.push({
      question: String(r.question ?? ""),
      outcomes, prices,
      change24h: Number(r.oneDayPriceChange ?? 0) || 0,
      liquidityUsd: Number(r.liquidityNum ?? r.liquidity ?? 0) || 0,
      endMs: Date.parse(String(r.endDate ?? "")),
    });
  }
  return out;
}

const STOP: Set<string> = new Set(["will", "the", "a", "an", "in", "on", "by", "of", "to", "be", "is", "at", "for", "or", "and", "yes", "no"]);
export function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w)));
}

/** Jaccard token overlap in [0,1]. */
export function matchScore(a: string, b: string): number {
  const ta: Set<string> = tokens(a); const tb: Set<string> = tokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter: number = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / (ta.size + tb.size - inter);
}

/**
 * Quote for one predicted instrument, or null when no public market
 * matches confidently. Outcome side: instrument.outcome_side when the
 * venue reports it ("yes"/"no" style), else the symbol's last segment;
 * if neither matches a Polymarket outcome label, no quote.
 */
export function quoteFor(inst: Instrument, markets: PolyMarket[]): Quote | null {
  let best: PolyMarket | null = null; let bestScore: number = 0;
  for (const m of markets) {
    const s: number = matchScore(inst.name, m.question);
    if (s > bestScore) { bestScore = s; best = m; }
  }
  if (!best || bestScore < 0.6) return null;
  const sideRaw: string = (inst.outcome_side ?? inst.symbol.split("-").pop() ?? "").toLowerCase();
  const idx: number = best.outcomes.findIndex((o) => o.toLowerCase() === sideRaw);
  if (idx < 0) return null;
  // oneDayPriceChange is quoted for outcomes[0]; mirror for the other side.
  const change24h: number = idx === 0 ? best.change24h : -best.change24h;
  return {
    price: best.prices[idx], change24h,
    liquidityUsd: best.liquidityUsd,
    matchedName: best.question, matchScore: bestScore,
  };
}
