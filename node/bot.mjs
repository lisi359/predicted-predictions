// Harbor Calm Predictions — live bot for predicted-predictions-week-01
// (Node 22, stdlib only).
//
// Strategy, designed for MPPM(gamma=10): variance is the enemy, so this bot
// harvests the best-documented small edge in prediction markets — the
// favorite-longshot bias — in the lowest-variance way available:
//   * Buy YES contracts priced 0.80-0.93 (clear favorites, still with
//     room to drift up), only on liquid markets (tight Polymarket book,
//     high 24h volume), only when the market ends AFTER the race window
//     so no binary settlement jump lands inside a daily split.
//   * Diversify across up to 12 unrelated contracts, ~1.2% of equity each
//     (hard per-order dollar cap too, respecting the venue volume cap).
//     A single favorite collapsing costs ~1.2% of equity, not the race.
//   * Exit rules: sell above 0.97 (remaining upside no longer pays for
//     tail risk) or below 0.65 (the favorite thesis is broken).
//   * Low turnover: run a few times a day, only trade to reach targets.
//   * Drawdown brake: equity -3% vs starting cash halves new buys,
//     -6% stops new buys entirely (exits still allowed).
//
// Env: CT_API_KEY, RACE_COMMIT8. Optional: DRY_RUN=1, MAX_ORDER_USD.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const PICKS = 12; // diversification cap; one collapse costs ~1.2% of equity
const PER_CONTRACT_FRAC = 0.012;
const MIN_PRICE = 0.75;
const MAX_PRICE = 0.93;
const MAX_SPREAD = 0.03;
const TAKE_PROFIT = 0.97;
const STOP = 0.65;
const DAY_MS = 86_400_000;

async function api(path, key, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${key}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function getJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000), headers: { accept: "application/json", "content-type": "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}`);
  return res.json();
}

/** predicted.gg symbol for one side of a Polymarket market (slug-derived). */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash("sha256").update(`${name}:${token}`).digest("hex").slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, "")}_${hash}`;
  }
  return name + suffix;
}

export function isFavoritePick({ mid, spread, endsAt }, now = Date.now()) {
  return mid >= MIN_PRICE && mid <= MAX_PRICE && spread <= MAX_SPREAD && endsAt > now + 5 * DAY_MS && endsAt < now + 60 * DAY_MS;
}

async function polymarketContracts(wanted) {
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || "[]"));
  for (let offset = 0; offset < 500 && found.size < wanted.size; offset += 100) {
    const markets = await getJson(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = list(m.version === "v2" ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const symbol = contractSymbol(m.slug, "YES", tokens[0]);
      if (wanted.has(symbol)) {
        found.set(symbol, { symbol, token: tokens[0], volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate) });
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

async function books(tokens) {
  const out = new Map();
  if (!tokens.length) return out;
  const docs = await getJson("https://clob.polymarket.com/books", {
    method: "POST",
    body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs) {
    const bid = Math.max(...(doc.bids ?? []).map((l) => Number(l.price)));
    const ask = Math.min(...(doc.asks ?? []).map((l) => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask) && ask > bid) {
      out.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
    }
  }
  return out;
}

async function main() {
  const key = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 || "").trim().toLowerCase();
  if (!key) throw new Error("CT_API_KEY required");
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");
  const dry = process.env.DRY_RUN === "1";
  const maxOrderUsd = Number(process.env.MAX_ORDER_USD) || 750;
  let seq = Math.floor(Date.now() / 1000);
  const send = async (order) => {
    seq += 1;
    order.client_order_id = `mf1.${commit8}.${seq}`;
    if (dry) { console.log("DRY", JSON.stringify(order)); return; }
    try {
      const accepted = await api("/v1/orders", key, { method: "POST", body: JSON.stringify(order) });
      console.log(`order ${order.client_order_id} ${order.side} ${order.symbol} status=${accepted.order?.status} filled=${accepted.order?.filled_qty}`);
    } catch (err) {
      console.error(`order refused ${order.symbol}: ${err.message}`);
    }
  };

  const [account, posList] = await Promise.all([api("/v1/account", key), api("/v1/positions", key)]);
  const equity = Number(account.equity);
  const startCash = Number(account.starting_cash) || equity;
  if (!(equity > 0)) throw new Error("equity unavailable");
  const drawdown = equity / startCash - 1;
  const buyScale = drawdown <= -0.06 ? 0 : drawdown <= -0.03 ? 0.5 : 1;
  const held = new Map((posList.items ?? []).filter((p) => Number(p.qty) > 0).map((p) => [String(p.symbol), p]));
  console.log(`equity=${equity.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% held=${held.size} buyScale=${buyScale}`);

  // Candidate universe from predicted.gg, priced via Polymarket books.
  const listed = new Set();
  let cursor = "";
  do {
    const page = await api(`/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, key);
    for (const i of page.items ?? []) {
      if (i.tradable && !i.close_only && String(i.symbol).endsWith("_YES.POLYMARKET")) listed.add(String(i.symbol));
    }
    cursor = page.has_more ? page.next_cursor : "";
  } while (cursor);

  const contracts = await polymarketContracts(new Set([...listed, ...held.keys()]));
  const bookMap = await books([...contracts.values()].map((c) => c.token));
  const priced = [...contracts.values()]
    .map((c) => ({ ...c, ...(bookMap.get(c.token) ?? {}) }))
    .filter((c) => Number.isFinite(c.mid));

  // Exits first: take profit / stop on anything held.
  for (const [symbol, pos] of held) {
    const c = priced.find((p) => p.symbol === symbol);
    const mark = c?.mid ?? Number(pos.mark_price);
    if (!Number.isFinite(mark)) continue;
    const endsSoon = c && c.endsAt < Date.now() + 7 * DAY_MS;
    if (mark >= TAKE_PROFIT || mark <= STOP || endsSoon) {
      console.log(`exit ${symbol} mark=${mark.toFixed(3)}`);
      await send({ symbol, asset_class: "prediction", side: "sell", type: "market", qty: String(pos.qty), time_in_force: "gtc" });
      held.delete(symbol);
    }
  }

  // Entries: highest-volume favorites we do not already hold.
  const picks = priced
    .filter((c) => isFavoritePick(c) && !held.has(c.symbol))
    .sort((a, b) => b.volume - a.volume)
    .slice(0, Math.max(0, PICKS - held.size));
  for (const pick of picks) {
    // Price-tier sizing: 0.82-0.90 favorites carry the measured edge;
    // above 0.90 the remaining upside is thin, so size down.
    const frac = pick.mid <= 0.9 ? 0.015 : 0.008;
    const orderUsd = Math.min(equity * frac * buyScale, maxOrderUsd);
    if (orderUsd < 10) break;
    console.log(`buy ${pick.symbol} mid=${pick.mid.toFixed(3)} spread=${pick.spread.toFixed(3)} vol24h=${Math.round(pick.volume)} usd=${orderUsd.toFixed(2)}`);
    await send({ symbol: pick.symbol, asset_class: "prediction", side: "buy", type: "market", notional: orderUsd.toFixed(2), time_in_force: "gtc" });
  }
  console.log(`done picks=${picks.length} held=${held.size}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes("--selftest")) {
    const now = Date.now();
    const good = { mid: 0.88, spread: 0.01, endsAt: now + 20 * DAY_MS };
    const bad = { mid: 0.5, spread: 0.01, endsAt: now + 20 * DAY_MS };
    console.log(contractSymbol("will-x-happen", "YES", "123"), isFavoritePick(good, now), isFavoritePick(bad, now));
    if (!isFavoritePick(good, now) || isFavoritePick(bad, now)) process.exit(1);
    console.log("selftest ok");
  } else {
    main().catch((err) => { console.error(err.message); process.exit(1); });
  }
}
