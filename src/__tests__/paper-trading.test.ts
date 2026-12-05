import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import {
  paperTrade,
  paperSummary,
  formatPaperSummary,
  PAPER_MAX_TRADES_PER_DAY,
  type PriceFetcher,
} from "../paper-trading.js";

function fixedPrices(map: Record<string, number>): PriceFetcher {
  return async (symbols) => Object.fromEntries(symbols.filter((s) => map[s]).map((s) => [s, map[s]]));
}

describe("paper trading", () => {
  const now = new Date("2026-12-05T12:00:00Z");

  it("buys and sells with fees and slippage, never more than cash", async () => {
    const db = new Database(":memory:");
    const prices = fixedPrices({ BTC: 100_000, ETH: 4_000 });
    const buy = await paperTrade(db, { side: "buy", symbol: "eth", usdAmount: 400, reason: "testing a buy here" }, prices, now);
    expect(buy).toContain("PAPER BUY");
    expect(await paperTrade(db, { side: "buy", symbol: "ETH", usdAmount: 5000, reason: "too much money here" }, prices, now)).toContain("not enough");
    const s1 = (await paperSummary(db, prices, now))!;
    expect(s1.cash).toBeCloseTo(600);
    expect(s1.value).toBeLessThan(1000); // fee + slippage cost something
    const sell = await paperTrade(db, { side: "sell", symbol: "ETH", sellAll: true, reason: "closing the position" }, prices, now);
    expect(sell).toContain("PAPER SELL");
    const s2 = (await paperSummary(db, prices, now))!;
    expect(s2.positions).toHaveLength(0);
    expect(s2.cash).toBeGreaterThan(990);
    expect(s2.cash).toBeLessThan(1000);
    expect(s2.tradeCount).toBe(2);
    expect(formatPaperSummary(s2)).toContain("Benchmark");
  });

  it("rejects unknown symbols, missing reasons and overtrading", async () => {
    const db = new Database(":memory:");
    const prices = fixedPrices({ BTC: 100_000, ETH: 4_000 });
    expect(await paperTrade(db, { side: "buy", symbol: "PEPE", usdAmount: 10, reason: "meme coin yolo trade" }, prices, now)).toContain("unknown symbol");
    expect(await paperTrade(db, { side: "buy", symbol: "ETH", usdAmount: 10, reason: "" }, prices, now)).toContain("reason");
    for (let i = 0; i < PAPER_MAX_TRADES_PER_DAY; i++) {
      expect(await paperTrade(db, { side: "buy", symbol: "ETH", usdAmount: 10, reason: "small test buy order" }, prices, now)).toContain("PAPER BUY");
    }
    expect(await paperTrade(db, { side: "buy", symbol: "ETH", usdAmount: 10, reason: "one buy too many" }, prices, now)).toContain("daily limit");
  });

  it("shows no account before the first trade", async () => {
    const db = new Database(":memory:");
    expect(formatPaperSummary(await paperSummary(db, fixedPrices({}), now))).toContain("No paper account");
  });
});
