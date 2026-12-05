/**
 * Paper trading: a virtual portfolio with play money and live prices.
 *
 * Nothing here touches the wallet, signs a transaction or moves real funds.
 * State lives in three local tables of the agent's own SQLite database.
 */

import type BetterSqlite3 from "better-sqlite3";
import type { AutomatonTool } from "./types.js";

export const PAPER_START_CASH = 1000;
/** Exchange fee per trade (0.3 %, typical for a DEX swap on Base). */
export const PAPER_FEE_RATE = 0.003;
/** Price moves against you by this much on every fill (0.2 %). */
export const PAPER_SLIPPAGE_RATE = 0.002;
/** Hard cap so the agent does not burn AI budget by overtrading. */
export const PAPER_MAX_TRADES_PER_DAY = 10;
export const PAPER_SYMBOLS = ["BTC", "ETH", "SOL", "LINK", "AVAX", "DOGE", "XRP", "ADA", "AERO"] as const;

type Db = BetterSqlite3.Database;
export type PriceFetcher = (symbols: string[]) => Promise<Record<string, number>>;

interface Account {
  started_at: string;
  start_cash: number;
  cash: number;
  btc_start_price: number;
}

export function ensurePaperTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS paper_account (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      started_at TEXT NOT NULL,
      start_cash REAL NOT NULL,
      cash REAL NOT NULL,
      btc_start_price REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paper_positions (
      symbol TEXT PRIMARY KEY,
      qty REAL NOT NULL,
      cost_usd REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      side TEXT NOT NULL,
      symbol TEXT NOT NULL,
      qty REAL NOT NULL,
      price REAL NOT NULL,
      fee_usd REAL NOT NULL,
      usd REAL NOT NULL,
      reason TEXT
    );
  `);
}

/** Live spot prices in USD from Coinbase's public API (no key needed). */
export const fetchCoinbasePrices: PriceFetcher = async (symbols) => {
  const out: Record<string, number> = {};
  await Promise.all(
    symbols.map(async (s) => {
      try {
        const res = await fetch(`https://api.coinbase.com/v2/prices/${s}-USD/spot`, {
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return;
        const body = (await res.json()) as { data?: { amount?: string } };
        const p = parseFloat(body.data?.amount ?? "");
        if (Number.isFinite(p) && p > 0) out[s] = p;
      } catch {
        // leave the symbol out; callers report it as unavailable
      }
    }),
  );
  return out;
};

function normSymbol(v: unknown): string | null {
  const s = String(v ?? "").trim().toUpperCase();
  return (PAPER_SYMBOLS as readonly string[]).includes(s) ? s : null;
}

function getAccount(db: Db): Account | undefined {
  return db.prepare("SELECT started_at, start_cash, cash, btc_start_price FROM paper_account WHERE id = 1").get() as
    | Account
    | undefined;
}

async function getOrOpenAccount(db: Db, prices: PriceFetcher, now: Date): Promise<Account> {
  ensurePaperTables(db);
  const acc = getAccount(db);
  if (acc) return acc;
  const btc = (await prices(["BTC"])).BTC;
  if (!btc) throw new Error("Price feed unavailable, could not open the paper account. Try again later.");
  db.prepare(
    "INSERT INTO paper_account (id, started_at, start_cash, cash, btc_start_price) VALUES (1, ?, ?, ?, ?)",
  ).run(now.toISOString(), PAPER_START_CASH, PAPER_START_CASH, btc);
  return getAccount(db)!;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;

export async function paperTrade(
  db: Db,
  params: { side: string; symbol: string; usdAmount?: number; sellAll?: boolean; reason?: string },
  prices: PriceFetcher = fetchCoinbasePrices,
  now: Date = new Date(),
): Promise<string> {
  const side = String(params.side).toLowerCase();
  if (side !== "buy" && side !== "sell") return "Error: side must be buy or sell.";
  const symbol = normSymbol(params.symbol);
  if (!symbol) return `Error: unknown symbol. Allowed: ${PAPER_SYMBOLS.join(", ")}.`;
  const reason = String(params.reason ?? "").trim();
  if (reason.length < 10) return "Error: give a short reason (at least 10 characters) for every trade.";

  const acc = await getOrOpenAccount(db, prices, now);
  const dayStart = now.toISOString().slice(0, 10);
  const todays = (db.prepare("SELECT COUNT(*) AS c FROM paper_trades WHERE ts >= ?").get(dayStart) as { c: number }).c;
  if (todays >= PAPER_MAX_TRADES_PER_DAY) {
    return `Blocked: daily limit of ${PAPER_MAX_TRADES_PER_DAY} paper trades reached. Overtrading mostly loses money to fees. Try again tomorrow (UTC).`;
  }

  const spot = (await prices([symbol]))[symbol];
  if (!spot) return `Error: no live price for ${symbol} right now. Nothing was traded.`;

  const pos = db.prepare("SELECT qty, cost_usd FROM paper_positions WHERE symbol = ?").get(symbol) as
    | { qty: number; cost_usd: number }
    | undefined;

  if (side === "buy") {
    const amount = Number(params.usdAmount);
    if (!Number.isFinite(amount) || amount < 1) return "Error: usd_amount must be at least 1.";
    if (amount > acc.cash + 1e-9) return `Error: not enough play cash. Available: ${usd(acc.cash)}.`;
    const price = spot * (1 + PAPER_SLIPPAGE_RATE);
    const fee = amount * PAPER_FEE_RATE;
    const qty = (amount - fee) / price;
    db.transaction(() => {
      db.prepare("UPDATE paper_account SET cash = cash - ? WHERE id = 1").run(amount);
      db.prepare(
        "INSERT INTO paper_positions (symbol, qty, cost_usd) VALUES (?, ?, ?) ON CONFLICT(symbol) DO UPDATE SET qty = qty + excluded.qty, cost_usd = cost_usd + excluded.cost_usd",
      ).run(symbol, qty, amount);
      db.prepare(
        "INSERT INTO paper_trades (ts, side, symbol, qty, price, fee_usd, usd, reason) VALUES (?, 'buy', ?, ?, ?, ?, ?, ?)",
      ).run(now.toISOString(), symbol, qty, price, fee, amount, reason);
    })();
    return `PAPER BUY ${qty.toPrecision(6)} ${symbol} at ${usd(price)} for ${usd(amount)} (fee ${usd(fee)}). Play cash left: ${usd(acc.cash - amount)}. No real money moved.`;
  }

  if (!pos || pos.qty <= 0) return `Error: you hold no ${symbol}.`;
  const price = spot * (1 - PAPER_SLIPPAGE_RATE);
  let qty: number;
  if (params.sellAll) {
    qty = pos.qty;
  } else {
    const amount = Number(params.usdAmount);
    if (!Number.isFinite(amount) || amount < 1) return "Error: usd_amount must be at least 1 (or set sell_all).";
    qty = Math.min(pos.qty, amount / price);
  }
  const gross = qty * price;
  const fee = gross * PAPER_FEE_RATE;
  const proceeds = gross - fee;
  const costPart = pos.cost_usd * (qty / pos.qty);
  const realized = proceeds - costPart;
  db.transaction(() => {
    db.prepare("UPDATE paper_account SET cash = cash + ? WHERE id = 1").run(proceeds);
    if (pos.qty - qty < 1e-12) {
      db.prepare("DELETE FROM paper_positions WHERE symbol = ?").run(symbol);
    } else {
      db.prepare("UPDATE paper_positions SET qty = qty - ?, cost_usd = cost_usd - ? WHERE symbol = ?").run(
        qty,
        costPart,
        symbol,
      );
    }
    db.prepare(
      "INSERT INTO paper_trades (ts, side, symbol, qty, price, fee_usd, usd, reason) VALUES (?, 'sell', ?, ?, ?, ?, ?, ?)",
    ).run(now.toISOString(), symbol, qty, price, fee, proceeds, reason);
  })();
  return `PAPER SELL ${qty.toPrecision(6)} ${symbol} at ${usd(price)}, got ${usd(proceeds)} (fee ${usd(fee)}). Realized P/L on this sale: ${usd(realized)}. No real money moved.`;
}

export interface PaperSummary {
  startedAt: string;
  days: number;
  startCash: number;
  cash: number;
  value: number;
  returnPct: number;
  btcHoldReturnPct?: number;
  feesPaid: number;
  tradeCount: number;
  positions: { symbol: string; qty: number; cost: number; value?: number }[];
  missingPrices: string[];
}

export async function paperSummary(
  db: Db,
  prices: PriceFetcher = fetchCoinbasePrices,
  now: Date = new Date(),
): Promise<PaperSummary | null> {
  ensurePaperTables(db);
  const acc = getAccount(db);
  if (!acc) return null;
  const rows = db.prepare("SELECT symbol, qty, cost_usd FROM paper_positions ORDER BY symbol").all() as {
    symbol: string;
    qty: number;
    cost_usd: number;
  }[];
  const p = await prices([...new Set(["BTC", ...rows.map((r) => r.symbol)])]);
  const missing: string[] = [];
  let value = acc.cash;
  const positions = rows.map((r) => {
    const price = p[r.symbol];
    if (!price) {
      missing.push(r.symbol);
      value += r.cost_usd; // fall back to cost so the total stays sensible
      return { symbol: r.symbol, qty: r.qty, cost: r.cost_usd };
    }
    value += r.qty * price;
    return { symbol: r.symbol, qty: r.qty, cost: r.cost_usd, value: r.qty * price };
  });
  const t = db.prepare("SELECT COUNT(*) AS c, COALESCE(SUM(fee_usd), 0) AS f FROM paper_trades").get() as {
    c: number;
    f: number;
  };
  return {
    startedAt: acc.started_at,
    days: Math.max(0, (now.getTime() - Date.parse(acc.started_at)) / 86_400_000),
    startCash: acc.start_cash,
    cash: acc.cash,
    value,
    returnPct: (value / acc.start_cash - 1) * 100,
    btcHoldReturnPct: p.BTC ? (p.BTC / acc.btc_start_price - 1) * 100 : undefined,
    feesPaid: t.f,
    tradeCount: t.c,
    positions,
    missingPrices: missing,
  };
}

export function formatPaperSummary(s: PaperSummary | null): string {
  if (!s) return "No paper account yet. It opens with the first paper_trade.";
  const lines = [
    `PAPER PORTFOLIO (play money, started ${s.startedAt.slice(0, 10)}, ${s.days.toFixed(1)} days)`,
    `Value: ${usd(s.value)} of ${usd(s.startCash)} start -> ${pct(s.returnPct)}`,
    s.btcHoldReturnPct !== undefined
      ? `Benchmark, just holding BTC since start: ${pct(s.btcHoldReturnPct)} (you are ${pct(s.returnPct - s.btcHoldReturnPct)} vs. that)`
      : "Benchmark BTC: price unavailable",
    `Cash: ${usd(s.cash)} | Trades: ${s.tradeCount} | Fees paid: ${usd(s.feesPaid)}`,
  ];
  for (const pos of s.positions) {
    lines.push(
      `  ${pos.symbol}: ${pos.qty.toPrecision(6)} (cost ${usd(pos.cost)}` +
        (pos.value !== undefined ? `, now ${usd(pos.value)}, ${pct((pos.value / pos.cost - 1) * 100)})` : ", price unavailable)"),
    );
  }
  return lines.join("\n");
}

export function recentPaperTrades(db: Db, limit = 10): string {
  ensurePaperTables(db);
  const rows = db
    .prepare("SELECT ts, side, symbol, qty, price, usd, reason FROM paper_trades ORDER BY id DESC LIMIT ?")
    .all(limit) as { ts: string; side: string; symbol: string; qty: number; price: number; usd: number; reason: string }[];
  if (!rows.length) return "No paper trades yet.";
  return rows
    .map((r) => `${r.ts.slice(0, 16).replace("T", " ")} ${r.side.toUpperCase()} ${r.symbol} ${usd(r.usd)} @ ${usd(r.price)} — ${r.reason}`)
    .join("\n");
}

const PAPER_ONLY =
  "PAPER TRADING ONLY: play money, live prices, nothing touches your wallet. " +
  "Never trade real tokens, never sign swaps and never write scripts that move real funds; your creator has not allowed real trading.";

export function createPaperTradingTools(prices: PriceFetcher = fetchCoinbasePrices): AutomatonTool[] {
  return [
    {
      name: "paper_prices",
      description: `Live USD spot prices (Coinbase) for: ${PAPER_SYMBOLS.join(", ")}. Free, no payment.`,
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          symbols: { type: "array", items: { type: "string" }, description: "Symbols, default all" },
        },
      },
      execute: async (args) => {
        const req = Array.isArray(args.symbols) ? (args.symbols as unknown[]).map(normSymbol).filter(Boolean) : [];
        const list = (req.length ? req : [...PAPER_SYMBOLS]) as string[];
        const p = await prices(list);
        return list.map((s) => `${s}: ${p[s] ? usd(p[s]) : "unavailable"}`).join("\n");
      },
    },
    {
      name: "paper_trade",
      description:
        `${PAPER_ONLY} Buy or sell in your virtual portfolio (start $${PAPER_START_CASH} play cash). ` +
        `Realistic costs: ${PAPER_FEE_RATE * 100}% fee + ${PAPER_SLIPPAGE_RATE * 100}% slippage per trade, max ${PAPER_MAX_TRADES_PER_DAY} trades per day. ` +
        "Your creator reads every trade and its reason; the goal is to learn honestly whether your trading would beat simply holding BTC.",
      category: "memory",
      riskLevel: "safe",
      parameters: {
        type: "object",
        properties: {
          side: { type: "string", enum: ["buy", "sell"] },
          symbol: { type: "string", description: PAPER_SYMBOLS.join(", ") },
          usd_amount: { type: "number", description: "USD to spend (buy) or to sell worth of (sell)" },
          sell_all: { type: "boolean", description: "Sell the whole position" },
          reason: { type: "string", description: "Why, in one sentence (required)" },
        },
        required: ["side", "symbol", "reason"],
      },
      execute: async (args, ctx) =>
        paperTrade(
          ctx.db.raw,
          {
            side: args.side as string,
            symbol: args.symbol as string,
            usdAmount: args.usd_amount as number | undefined,
            sellAll: args.sell_all === true,
            reason: args.reason as string | undefined,
          },
          prices,
        ),
    },
    {
      name: "paper_portfolio",
      description: `${PAPER_ONLY} Shows your virtual portfolio, profit/loss, fees, the BTC-hold benchmark and the last trades.`,
      category: "memory",
      riskLevel: "safe",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) =>
        `${formatPaperSummary(await paperSummary(ctx.db.raw, prices))}\n\nLast trades:\n${recentPaperTrades(ctx.db.raw, 5)}`,
    },
  ];
}
