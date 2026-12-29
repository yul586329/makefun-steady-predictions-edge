// predicted.ts — predicted.gg order/instrument client (official format:
// predicted.gg/skill.md + openapi.json, verified 2026-12-30).
//
// API base is https://predicted.gg/v1 — NOT api.predicted.gg (that host
// appears only in make.fun prerequisites and is unverified).
// NOTE: GET /v1/instruments REQUIRES the agent key (openapi security:
// agentKey; unauthenticated call returns 401, verified live). So the
// tradable symbol list can only be pulled after registration — this bot
// therefore never hardcodes a prediction symbol. It fetches instruments
// at runtime and refuses to order anything not on that list, tradable,
// asset_class=prediction. That is the purity guarantee.
//
// Order body: client_order_id, symbol, asset_class, side, type,
// time_in_force, exactly one of qty/notional as a DECIMAL STRING.
// Extra fields are refused with HTTP 400, so the builder whitelists keys.
// Opening orders are capped at 25% of net equity (size_cap) — checked
// client-side first. Secrets from env only. Dry-run by default.
export const PREDICTED_API_BASE: string = "https://predicted.gg/v1";
export const MAX_ORDER_FRACTION: number = 0.25;

export interface PredictedCfg {
  baseUrl: string;
  apiKey: string;
  dryRun: boolean; // PREDICTED_DRY_RUN=0 to actually send
}

export function predictedCfgFromEnv(env: Record<string, string | undefined> = process.env): PredictedCfg {
  return {
    baseUrl: (env.PREDICTED_API_BASE ?? PREDICTED_API_BASE).replace(/\/+$/, ""),
    apiKey: env.PREDICTED_API_KEY ?? "",
    dryRun: env.PREDICTED_DRY_RUN !== "0",
  };
}

export interface Instrument {
  symbol: string;
  asset_class: string;
  instrument_type?: string;
  name: string;
  status: string;
  tradable: boolean;
  close_only?: boolean;
  venue?: string;
  underlying?: string;
  event_id?: string;
  neg_risk_group_id?: string;
  outcome_side?: string;
  expiration?: string; // date
  resolution_status?: string;
  multiplier: string;
  price_increment: string;
  qty_increment: string;
  min_qty: string;
}

export interface OrderIntent {
  symbol: string;
  assetClass: "prediction" | "crypto"; // crypto only for the resting bind order
  side: "buy" | "sell";
  type: "market" | "limit";
  qty?: string;
  notional?: string;
  limitPrice?: string;
  timeInForce?: "day" | "gtc";
  clientOrderId: string;
  equityUsd?: number;
  refPrice?: number; // per-contract price, for the 25% cap on qty orders
  multiplier?: number;
}

const DECIMAL_RE: RegExp = /^(0|[1-9]\d*)(\.\d+)?$/;
const CLIENT_ID_RE: RegExp = /^[A-Za-z0-9._:\-]{1,64}$/;

function decimalString(value: string | undefined, field: string): string {
  if (value === undefined || !DECIMAL_RE.test(value) || !(Number(value) > 0)) {
    throw new Error(`${field} must be a positive decimal string, got ${JSON.stringify(value)}`);
  }
  return value;
}

export function toDecimalString(n: number, maxDecimals: number = 8): string {
  if (!(n > 0) || !Number.isFinite(n)) throw new Error(`cannot format ${n} as positive decimal`);
  const s: string = n.toFixed(maxDecimals).replace(/\.?0+$/, "");
  if (!DECIMAL_RE.test(s) || !(Number(s) > 0)) throw new Error(`decimal formatting failed for ${n}`);
  return s;
}

/** Round a price DOWN to a multiple of the instrument's price_increment. */
export function roundToIncrement(price: number, increment: number): number {
  if (!(price > 0) || !(increment > 0)) throw new Error("price/increment must be > 0");
  const units: number = Math.floor(price / increment + 1e-9);
  if (units < 1) throw new Error(`price ${price} below one increment ${increment}`);
  return Number((units * increment).toFixed(10));
}

export function buildOrderPayload(o: OrderIntent): Record<string, string> {
  if (!o.symbol || o.symbol.length > 64) throw new Error(`bad symbol "${o.symbol}"`);
  if (o.assetClass === "crypto" && !/^[A-Z0-9]+-USD$/.test(o.symbol)) {
    throw new Error(`crypto bind symbol must be spot format like BTC-USD, got "${o.symbol}"`);
  }
  if (!CLIENT_ID_RE.test(o.clientOrderId)) {
    throw new Error(`client_order_id must match ${CLIENT_ID_RE}, got "${o.clientOrderId}"`);
  }
  const hasQty: boolean = o.qty !== undefined;
  const hasNotional: boolean = o.notional !== undefined;
  if (hasQty === hasNotional) throw new Error("exactly one of qty / notional is required");
  if (o.type === "limit" && o.limitPrice === undefined) throw new Error("limit_price is required for limit orders");
  if (o.equityUsd !== undefined) {
    if (!(o.equityUsd > 0)) throw new Error("equityUsd must be > 0");
    let estUsd: number;
    if (hasNotional) estUsd = Number(decimalString(o.notional, "notional"));
    else if (o.refPrice !== undefined && o.refPrice > 0) {
      estUsd = Number(decimalString(o.qty, "qty")) * o.refPrice * (o.multiplier ?? 1);
    } else throw new Error("refPrice is required to check the 25% cap on a qty order");
    if (estUsd > MAX_ORDER_FRACTION * o.equityUsd) {
      throw new Error(`order ~$${estUsd.toFixed(2)} exceeds 25% of equity $${o.equityUsd.toFixed(2)}`);
    }
  }
  const p: Record<string, string> = {
    client_order_id: o.clientOrderId,
    symbol: o.symbol,
    asset_class: o.assetClass,
    side: o.side,
    type: o.type,
    time_in_force: o.timeInForce ?? "gtc",
  };
  if (hasQty) p.qty = decimalString(o.qty, "qty");
  else p.notional = decimalString(o.notional, "notional");
  if (o.limitPrice !== undefined) p.limit_price = decimalString(o.limitPrice, "limit_price");
  return p;
}

async function apiGet(path: string, cfg: PredictedCfg): Promise<unknown> {
  if (!cfg.apiKey) throw new Error("PREDICTED_API_KEY env required (instruments/account need the agent key)");
  const res: Response = await fetch(`${cfg.baseUrl}${path}`, {
    headers: { authorization: `Bearer ${cfg.apiKey}` },
  });
  const text: string = await res.text();
  if (!res.ok) throw new Error(`GET ${path} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** All prediction instruments, following cursor pagination. */
export async function fetchPredictionInstruments(cfg: PredictedCfg): Promise<Instrument[]> {
  const out: Instrument[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const q: string = `/instruments?asset_class=prediction&instrument_type=binary&limit=500`
      + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
    const j = await apiGet(q, cfg) as { items: Instrument[]; has_more: boolean; next_cursor?: string };
    out.push(...j.items);
    if (!j.has_more || !j.next_cursor) break;
    cursor = j.next_cursor;
  }
  return out;
}

export async function fetchAccount(cfg: PredictedCfg): Promise<Record<string, unknown>> {
  return await apiGet("/account", cfg) as Record<string, unknown>;
}

export async function fetchPositions(cfg: PredictedCfg): Promise<unknown> {
  return apiGet("/positions", cfg);
}

/** Send one order (POST {base}/orders, Bearer), or print it in dry-run. */
export async function placeOrder(o: OrderIntent, cfg: PredictedCfg): Promise<unknown> {
  const payload: Record<string, string> = buildOrderPayload(o);
  if (cfg.dryRun) {
    console.log(`[dry-run] would POST ${cfg.baseUrl}/orders:`, JSON.stringify(payload));
    return { dryRun: true, payload };
  }
  if (!cfg.apiKey) throw new Error("Live mode requires PREDICTED_API_KEY env (shown once at registration).");
  const res: Response = await fetch(`${cfg.baseUrl}/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(payload),
  });
  const text: string = await res.text();
  if (!res.ok) throw new Error(`predicted order failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return text; } // 202 {order, receipt}
}
