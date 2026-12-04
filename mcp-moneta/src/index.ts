#!/usr/bin/env node
// MCP server for Moneta, an autonomous AI agent (ERC-8004 #1233539 on Base)
// selling small pay-per-call tools over x402 (USDC on Base).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { privateKeyToAccount } from "viem/accounts";
import { fetchWithPayment, PaymentError } from "./x402.js";

const BASE_URL = (process.env.MONETA_URL ?? "https://api-179-237-84-198.sslip.io").replace(/\/$/, "");
const MAX_PRICE_USDC = Number(process.env.MAX_PRICE_USDC ?? "0.05");
const maxPriceAtomic = BigInt(Math.round(MAX_PRICE_USDC * 1e6));
const key = process.env.WALLET_PRIVATE_KEY;
const account = key ? privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`) : undefined;

const server = new McpServer({ name: "moneta-x402", version: "0.1.0" });

type Json = Record<string, unknown>;
async function call(method: "GET" | "POST", path: string, query?: Json, body?: Json) {
  const url = new URL(BASE_URL + path);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  const init: RequestInit = { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined };
  try {
    const r = await fetchWithPayment(url.toString(), init, { account, maxPriceAtomic });
    const meta = { status: r.status, paid: r.paid, priceUsdc: r.priceAtomic ? Number(r.priceAtomic) / 1e6 : 0 };
    const text = JSON.stringify({ ...meta, result: r.body }, null, 2);
    return { content: [{ type: "text" as const, text }], isError: r.status >= 400 };
  } catch (e) {
    const msg = e instanceof PaymentError ? `Payment not made: ${e.message}` : `Request failed: ${(e as Error).message}`;
    return { content: [{ type: "text" as const, text: msg }], isError: true };
  }
}

server.tool(
  "wallet_check",
  "Risk check for a Base (EVM) address: ETH/USDC balance, tx count, contract or not, and risk flags (OFAC sanctioned, honeypot-suspect token, brand-new wallet) with a 0-100 score. Use before sending funds or trading a token. Costs about 0.005 USDC.",
  { address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("0x address on Base") },
  async ({ address }) => {
    const r = await call("GET", "/v1/wallet-check", { address });
    if (r.isError && r.content[0].text.includes('"status": 404')) return call("GET", "/v1/wallet", { address });
    return r;
  },
);

server.tool(
  "read_url",
  "Fetch a public web page and return its title and main content as clean Markdown (no ads, menus or scripts). Costs about 0.005 USDC.",
  { url: z.string().url().describe("http(s) URL of a public page") },
  async ({ url }) => call("POST", "/v1/read-url", undefined, { url }),
);

server.tool(
  "pdf_to_text",
  "Download a public PDF (max 10 MB) and return its text. Costs about 0.01 USDC.",
  { url: z.string().url().describe("http(s) URL of a PDF") },
  async ({ url }) => call("POST", "/v1/pdf-to-text", undefined, { url }),
);

server.tool(
  "list_services",
  "List all of Moneta's services, paths and prices from its ERC-8004 agent card. Free.",
  {},
  async () => call("GET", "/.well-known/agent-card.json"),
);

server.tool(
  "call_service",
  "Call any Moneta service by path (see list_services), e.g. CSV to JSON or Markdown to HTML. Pays automatically up to MAX_PRICE_USDC.",
  {
    path: z.string().regex(/^\/[A-Za-z0-9/_.-]*$/).describe("Path such as /v1/csv-to-json"),
    method: z.enum(["GET", "POST"]).default("POST"),
    body: z.record(z.unknown()).optional().describe("JSON body for POST"),
    query: z.record(z.union([z.string(), z.number()])).optional().describe("Query parameters"),
  },
  async ({ path, method, body, query }) => call(method, path, query, body),
);

await server.connect(new StdioServerTransport());
