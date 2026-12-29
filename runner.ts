// runner.ts — one decision cycle per 6h. Dry-run by default; live only
// with PREDICTED_DRY_RUN=0 + PREDICTED_API_KEY + GIT_COMMIT set.
// Every race order is tagged mf1.<commit8>.<n> (100% tagged target).
// Only instruments returned by GET /v1/instruments?asset_class=prediction
// and passing strategy.eligible() are ever ordered — purity by construction.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fetchPolyMarkets, quoteFor } from "./market.ts";
import {
  fetchPredictionInstruments, placeOrder, predictedCfgFromEnv,
  roundToIncrement, toDecimalString, type Instrument,
} from "./predicted.ts";
import {
  DEFAULT_CFG, eligible, eventKey, exitDecision, pacing, pickEntries,
  raceTag, sizeQty, type Candidate,
} from "./strategy.ts";

export const SLUG: string = "predicted-predictions-week-01";
const DEADLINE_MS: number = Date.parse(process.env.RACE_END_UTC ?? "2027-01-02T23:47:00Z");
const EQUITY_USD: number = Number(process.env.EQUITY_USD ?? 100000);
const COMMIT8: string = (process.env.GIT_COMMIT ?? "").slice(0, 8);
const STATE_PATH: string = process.env.STATE_PATH ?? "./state.json";

interface Position { symbol: string; eventKey: string; qty: number; entryPrice: number; costUsd: number }
interface State { tagCounter: number; fills: number; positions: Position[]; windowStartMs: number; lastCycleMs: number }

function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
  return { tagCounter: 0, fills: 0, positions: [], windowStartMs: Date.now(), lastCycleMs: 0 };
}
function saveState(s: State): void { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }

/** One cycle. Returns orders sent (or dry-run printed). */
export async function runOnce(now: Date = new Date()): Promise<number> {
  if (!/^[0-9a-f]{8}$/i.test(COMMIT8)) {
    throw new Error("GIT_COMMIT env must be the real pushed commit (first 8 hex used in mf1.<commit8>.<n> tags).");
  }
  const cfg = DEFAULT_CFG;
  const pcfg = predictedCfgFromEnv();
  const st: State = loadState();
  const hoursLeft: number = (DEADLINE_MS - now.getTime()) / 3600000;
  if (hoursLeft <= 0) { console.log("race over"); return 0; }

  // Instruments first (needs agent key even in dry-run: no key, no list,
  // no orders — that refusal is intentional, see predicted.ts header).
  const instruments: Instrument[] = await fetchPredictionInstruments(pcfg);
  const universe: Instrument[] = instruments.filter((i) => eligible(i, DEADLINE_MS, cfg));
  const bySymbol: Map<string, Instrument> = new Map(universe.map((i) => [i.symbol, i]));
  const markets = await fetchPolyMarkets();
  console.log(`[${now.toISOString()}] instruments=${instruments.length} eligible=${universe.length} `
    + `polyMarkets=${markets.length} positions=${st.positions.length} fills=${st.fills} hoursLeft=${hoursLeft.toFixed(1)}`);

  let sent: number = 0;
  const send = async (inst: Instrument, side: "buy" | "sell", qty: number, limitPrice: number): Promise<void> => {
    st.tagCounter += 1;
    await placeOrder({
      symbol: inst.symbol, assetClass: "prediction", side, type: "limit",
      qty: toDecimalString(qty), limitPrice: toDecimalString(limitPrice),
      timeInForce: "gtc", clientOrderId: raceTag(COMMIT8, st.tagCounter),
      equityUsd: EQUITY_USD, refPrice: limitPrice, multiplier: Number(inst.multiplier) || 1,
    }, pcfg);
    sent += 1;
    if (!pcfg.dryRun) st.fills += 1; // count only real sends; reconcile vs window API
  };

  // 1) Exits first: take-profit / stop / deadline flatten.
  const stillHeld: Position[] = [];
  for (const pos of st.positions) {
    const inst: Instrument | undefined = bySymbol.get(pos.symbol)
      ?? instruments.find((i) => i.symbol === pos.symbol);
    const q = inst ? quoteFor(inst, markets) : null;
    const reason = exitDecision(pos.entryPrice, q?.price ?? pos.entryPrice, hoursLeft, cfg);
    if (reason === "hold" || !inst) { stillHeld.push(pos); continue; }
    // Sell limit 1c through the public price (floor 0.01) for fill odds.
    const inc: number = Number(inst.price_increment) || 0.01;
    const px: number = roundToIncrement(Math.max(inc, (q?.price ?? pos.entryPrice) - 0.01), inc);
    await send(inst, "sell", pos.qty, px);
    console.log(`  exit ${pos.symbol} ${reason} qty=${pos.qty} limit=${px}`);
  }
  st.positions = stillHeld;

  // 2) Entries (not in the flatten window).
  if (hoursLeft > 6) {
    const elapsedFrac: number = (now.getTime() - st.windowStartMs) / Math.max(1, DEADLINE_MS - st.windowStartMs);
    const pace = pacing(st.fills, elapsedFrac, cfg);
    const candidates: Candidate[] = [];
    for (const inst of universe) {
      const q = quoteFor(inst, markets);
      if (q) candidates.push({ inst, quote: q, eventKey: eventKey(inst) });
    }
    const heldEvents: Set<string> = new Set(st.positions.map((p) => p.eventKey));
    const heldGross: number = st.positions.reduce((s, p) => s + p.costUsd, 0);
    const picks: Candidate[] = pickEntries(candidates, heldEvents, st.positions.length,
      heldGross, EQUITY_USD, pace.dipThreshold, cfg);
    for (const c of picks) {
      const inc: number = Number(c.inst.price_increment) || 0.01;
      // Buy limit 1c through public price, hard-capped at band top.
      const px: number = roundToIncrement(Math.min(cfg.bandHi, c.quote.price + 0.01), inc);
      const qty: number = sizeQty(c.inst, px, cfg.maxPerContractUsd);
      if (qty <= 0) continue;
      await send(c.inst, "buy", qty, px);
      st.positions.push({ symbol: c.inst.symbol, eventKey: c.eventKey, qty, entryPrice: px, costUsd: qty * px });
      console.log(`  entry ${c.inst.symbol} qty=${qty} limit=${px} dip24h=${c.quote.change24h.toFixed(3)} "${c.quote.matchedName}"`);
    }
    // 3) Pacing fallback: badly behind on fills and no signal entries —
    // price-capped 0.50 limits on distinct eligible events, half size.
    if (picks.length === 0 && pace.fallbackAllowed) {
      const used: Set<string> = new Set(st.positions.map((p) => p.eventKey));
      let added: number = 0;
      for (const inst of universe) {
        if (added >= cfg.maxNewPerCycle || st.positions.length >= cfg.maxPositions) break;
        const ek: string = eventKey(inst);
        if (used.has(ek)) continue;
        const inc: number = Number(inst.price_increment) || 0.01;
        const px: number = roundToIncrement(0.5, inc);
        const qty: number = sizeQty(inst, px, cfg.maxPerContractUsd / 2);
        if (qty <= 0) continue;
        await send(inst, "buy", qty, px);
        st.positions.push({ symbol: inst.symbol, eventKey: ek, qty, entryPrice: px, costUsd: qty * px });
        used.add(ek); added += 1;
        console.log(`  pacing-fallback ${inst.symbol} qty=${qty} limit=${px} (behindBy=${pace.behindBy.toFixed(1)})`);
      }
    }
  }

  st.lastCycleMs = now.getTime();
  saveState(st);
  console.log(`[${now.toISOString()}] orders=${sent} fills=${st.fills} positions=${st.positions.length}${pcfg.dryRun ? " (dry-run)" : ""}`);
  return sent;
}

export async function runLive(): Promise<void> {
  const pollMs: number = Number(process.env.POLL_MINUTES ?? DEFAULT_CFG.cycleHours * 60) * 60000;
  for (;;) {
    try { await runOnce(); } catch (e: unknown) {
      console.error("cycle error:", e instanceof Error ? e.message : String(e));
    }
    if (Date.now() > DEADLINE_MS + 3600000) { console.log("race window over, exiting"); return; }
    await new Promise((res) => setTimeout(res, pollMs));
  }
}
